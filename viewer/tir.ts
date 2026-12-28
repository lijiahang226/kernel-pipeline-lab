import schema from "../spec/tir.schema.json" with { type: "json" };
import { check } from "./trace.ts";
import { validGrid, type GridPath } from "./estimate.ts";
import { parsePipe, isInstruction, type PipeCapture } from "../collector/pipe.ts";

type Role = "Cube" | "Vector";
import { validateProgram, type VectorProgram } from "./vector.ts";
export interface Allocation {
  id: string;
  name: string;
  bytes: number;
  space: string;
  dtype: string;
  sliceOf?: string;
  offset?: number;
}
export interface Action {
  node: number;
  stage?: number;
  wave?: number;
  line?: number;
  path: string;
  kind: "gemm" | "copy" | "simd";
  role: Role;
  pipe: string;
  reads: string[];
  writes: string[];
  title: string;
  bytes?: number;
  dual?: boolean;
  bridge?: string;
  dims?: number[];
  mmad?: number[];
  ops?: string[];
  vectorWork?: number[];
  direct?: number[];
  programs?: number[];
  programNote?: string;
  flags?: number[];
  vectors?: number[];
  region?: string;
  overlap?: number;
}
export interface Tir {
  format: "kernel-pipeline/tir-0.1" | "kernel-pipeline/source-0.1";
  source?: {
    chip: string;
    mode: "Kernel" | "MixedKernel";
    parameters: string;
    signature?: string;
    pipelines?: number;
    programs?: VectorProgram[];
    versioned?: number;
    gridStop?: string;
    split?: number;
    fallback?: string[];
    hf32?: "nearest_even" | "nearest_zero";
    grid?: GridPath[];
  };
  name: string;
  kernel: string;
  origin: string;
  revision?: string;
  file: string;
  sha256: string;
  inputs: string;
  generated?: string;
  block: number;
  blocks: number;
  sids: number;
  buffers: Allocation[];
  steps: Action[];
  sites: { line: number; role: Role; op: "arrive" | "wait"; pipe: string; event: number }[];
  activity?: PipeCapture;
}
export interface ValueLife {
  id: string;
  from: number;
  last: number;
  next?: number;
  readers: number[];
}
export const isTir = (x: unknown): x is Tir =>
  !!x &&
  typeof x === "object" &&
  "format" in x &&
  (x.format === "kernel-pipeline/tir-0.1" || x.format === "kernel-pipeline/source-0.1");
export function mapping(f: Tir) {
  return (
    (f.steps.some((s) => s.role === "Cube")
      ? "1 Cube" + (f.steps.some((s) => s.role === "Vector") ? " + " : "")
      : "") + (f.steps.some((s) => s.role === "Vector") ? f.sids + " Vector" : "")
  );
}
function requireTir(ok: unknown, why: string): asserts ok {
  if (!ok) throw Error("T01 · " + why);
}

export const routes: Record<string, string> = {
  "GM/UB": "Vector/MTE2",
  "UB/GM": "Vector/MTE3",
  "GM/L1": "Cube/MTE2",
  "UB/L1": "Vector/MTE3",
  "L1/L0A": "Cube/MTE1",
  "L1/L0B": "Cube/MTE1",
  "L0C/UB": "Cube/FIXP",
  "L0C/GM": "Cube/FIXP",
};
function validate(s: Action, b: Map<string, Allocation>, sids: number) {
  for (const ids of [s.reads, s.writes]) {
    requireTir(
      new Set(ids).size === ids.length && ids.every((id) => b.has(id)),
      "Duplicate or unknown buffer at " + s.title,
    );
  }
  const space = (id: string) => b.get(id)?.space;
  if (s.direct)
    requireTir(
      s.kind === "simd" &&
        s.vectorWork &&
        !s.programs &&
        s.direct.some(Boolean) &&
        [s.reads, s.writes].every((ids, i) => ids.some((id) => space(id) === "GM") === !!s.direct![i]),
      "Invalid direct Vector traffic",
    );
  const [src, other, acc] = s.reads,
    [dst] = s.writes;
  if (s.kind === "copy") {
    const group = (ids: string[]) => {
      const first = b.get(ids[0])!;
      return ids.length === 1 || (!!first.sliceOf && ids.every((id) => b.get(id)!.sliceOf === first.sliceOf));
    };
    const source = s.reads.filter((id) => id !== dst);
    const pair = space(src) + "/" + space(dst);
    const bridge = pair === "UB/L1" ? "Vector → Cube" : pair === "L0C/UB" ? "Cube → Vector" : undefined;
    requireTir(
      routes[pair] === s.role + "/" + s.pipe &&
        group(s.writes) &&
        source.length > 0 &&
        group(source) &&
        (!s.reads.includes(dst) ||
          (s.writes.length === 1 && s.reads.at(-1) === dst && !b.get(dst)?.sliceOf)) &&
        s.bytes &&
        s.bridge === bridge &&
        (!bridge || s.dual) &&
        !!s.region === pair.includes("GM") &&
        (!s.overlap || (space(src) === "GM" && s.overlap <= s.bytes / 2 && sids === 2)),
      "Invalid DMA at " + s.title,
    );
  } else {
    requireTir(!s.region && !s.bridge && !s.bytes && !s.overlap, "Unexpected transfer attributes");
    if (s.kind === "gemm") {
      requireTir(
        s.role === "Cube" &&
          s.pipe === "CUBE" &&
          s.dims &&
          s.writes.length === 1 &&
          space(src) === "L0A" &&
          space(other) === "L0B" &&
          space(dst) === "L0C" &&
          (s.reads.length === 2 || (s.reads.length === 3 && acc === dst)),
        "Invalid Cube operands",
      );
    } else
      requireTir(
        s.role === "Vector" &&
          s.pipe === "VECTOR" &&
          s.ops &&
          s.vectors?.every((v) => v < sids) &&
          [...s.reads, ...s.writes].every((id) => space(id) === "UB" || (s.direct && space(id) === "GM")),
        "Invalid SIMD scope",
      );
  }
}

export function analyzeTir(raw: unknown) {
  check(schema, raw, "$");
  const f = raw as Tir;
  const buffers = new Map(f.buffers.map((b) => [b.id, b]));
  const programs = f.source?.programs ?? [];
  requireTir(programs.reduce((n, p) => n + p.code.length, 0) <= 16384, "Vector detail limit exceeded");
  for (const p of programs) validateProgram(p, buffers);
  requireTir(
    buffers.size === f.buffers.length && f.block < f.blocks && (!f.sites.length || f.generated),
    "Invalid allocation, block or generated provenance",
  );
  const parents = new Map<string, Allocation>();
  for (const b of f.buffers) {
    if (b.sliceOf === undefined && b.offset === undefined) continue;
    const prev = parents.get(b.sliceOf!);
    requireTir(
      f.source &&
        b.sliceOf &&
        !buffers.has(b.sliceOf) &&
        b.space !== "GM" &&
        (prev
          ? prev.dtype === b.dtype && prev.space === b.space && prev.offset! + prev.bytes === b.offset
          : b.offset === 0),
      "Invalid local byte partition",
    );
    parents.set(b.sliceOf, b);
  }
  requireTir((f.source?.split ?? 0) === parents.size, "Inconsistent byte partitions");
  requireTir(
    f.steps.every(
      (s) =>
        (s.stage === undefined && s.wave === undefined) ||
        (f.source && s.stage !== undefined && s.wave !== undefined && s.wave >= s.stage),
    ),
    "Invalid pipeline stage",
  );
  if (f.format === "kernel-pipeline/source-0.1") {
    requireTir(
      f.source &&
        !f.generated &&
        !f.activity &&
        !f.sites.length &&
        (!f.source.grid ||
          (validGrid(f.source.grid, f.blocks) &&
            f.source.grid.every((g) => !g.blocks.includes(f.block)) &&
            f.steps.every((s) => s.kind !== "simd" || s.vectorWork))) &&
        (f.source.mode === "MixedKernel" || f.sids === 1) &&
        f.steps.every((s) => s.line !== undefined) &&
        (f.buffers.some((b) => b.space !== "GM") || f.steps.some((s) => s.direct)),
      "Invalid source evidence",
    );
  } else
    requireTir(
      !f.source && ["gemm", "simd"].every((k) => f.steps.some((s) => s.kind === k)),
      "Expected a mixed path",
    );
  if (f.activity !== undefined) {
    const c = parsePipe(f.activity);
    requireTir(
      !isInstruction(c) && c.kernel === f.kernel,
      "Expected a PipeTimeline for " + f.kernel + " with OpBasicInfo",
    );
  }
  const values: ValueLife[] = [],
    latest = new Map<string, ValueLife>();
  const incoming = f.steps.map(() => [] as ValueLife[]),
    outgoing = f.steps.map(() => [] as ValueLife[]);
  const fixed: number[][] = [];
  const causes: Map<number, Set<string>>[] = [];
  const issues: number[] = [],
    lanes = new Map<string, number>(),
    dependencies: number[][] = [];
  const stores = new Map<string, number>(),
    gmReaders = new Map<string, number[]>();
  const loads = new Map<string, Map<string, number>>(),
    repeated = new Map<number, number>();
  let read = 0,
    write = 0,
    overlap = 0;
  for (const [i, s] of f.steps.entries()) {
    validate(s, buffers, f.sids);
    if (s.direct) {
      read += s.direct[0];
      write += s.direct[1];
    }
    if (s.programs)
      requireTir(
        s.kind === "simd" &&
          s.programs.length === s.vectors?.length &&
          s.programs.every((j) =>
            programs[j]?.code.every(
              (t) => !t.ub || s.writes.includes(t.ub) || (t.unit === "Load" && s.reads.includes(t.ub)),
            ),
          ),
        "Invalid Vector program reference",
      );
    requireTir(!!s.mmad === (!!f.generated && s.kind === "gemm"), "Invalid generated matrix sites");
    const lane = s.role + " · " + s.pipe;
    const needs = new Set<number>();
    const reasons = new Map<number, Set<string>>();
    causes.push(reasons);
    const edge = (j: number, kind: string, into = needs) => {
      into.add(j);
      if (!reasons.has(j)) reasons.set(j, new Set());
      reasons.get(j)!.add(kind);
    };
    requireTir(
      !s.vectorWork ||
        (!!f.source &&
          s.kind === "simd" &&
          s.vectorWork.length === f.sids &&
          s.vectorWork.some((v) => v > 0)),
      "Invalid Vector work",
    );
    requireTir(!s.flags || (!!f.source && s.flags.every((j) => j < i)), "Invalid source flag dependency");
    for (const j of s.flags ?? []) edge(j, "Flag");
    if (lanes.has(lane)) edge(lanes.get(lane)!, "Engine");
    for (const id of s.reads) {
      if (buffers.get(id)!.space === "GM") {
        if (stores.has(id)) edge(stores.get(id)!, "GM data");
        if (!gmReaders.has(id)) gmReaders.set(id, []);
        gmReaders.get(id)!.push(i);
        if (s.direct) continue;
        read += s.bytes!;
        overlap += s.overlap ?? 0;
        if (!loads.has(id)) loads.set(id, new Map());
        const seen = loads.get(id)!;
        if (seen.has(s.region!)) repeated.set(i, seen.get(s.region!)!);
        seen.set(s.region!, i);
        continue;
      }
      const v = latest.get(id);
      requireTir(
        v,
        "Read before definition at " +
          s.title +
          " · " +
          buffers.get(id)!.name +
          (s.line ? " · L" + s.line : ""),
      );
      v.last = i;
      v.readers.push(i);
      incoming[i].push(v);
      edge(v.from, "Data");
    }
    const reuse = new Set<number>();
    for (const id of s.writes) {
      if (buffers.get(id)!.space === "GM") {
        if (stores.has(id)) edge(stores.get(id)!, "GM reuse");
        for (const reader of gmReaders.get(id) ?? []) if (reader !== i) edge(reader, "GM reuse");
        gmReaders.delete(id);
        stores.set(id, i);
        if (!s.direct) write += s.bytes!;
        loads.delete(id);
        continue;
      }
      const prev = latest.get(id);
      if (prev) {
        prev.next = i;
        // In-place updates stay on the original allocation even when another slot is available.
        const edges = s.reads.includes(id) ? needs : reuse;
        edge(prev.from, "Reuse", edges);
        for (const reader of prev.readers) if (reader !== i) edge(reader, "Reuse", edges);
      }
      const value = { id, from: i, last: i, readers: [] };
      values.push(value);
      latest.set(id, value);
      outgoing[i].push(value);
    }
    fixed.push([...needs]);
    for (const edge of reuse) needs.add(edge);
    dependencies.push([...needs]);
    issues.push(Math.max(0, ...Array.from(needs, (j) => issues[j] + 1)));
    lanes.set(lane, i);
  }
  requireTir(Number.isSafeInteger(read + write), "Unsafe traffic total");
  const slots = Math.max(...issues) + 1;
  const local = f.buffers.filter((b) => b.space !== "GM");
  const scopes = [...new Set(local.map((b) => b.space))];
  const profiles = new Map<string, number[]>();
  const peaks = scopes.map((space) => {
    const bs = local.filter((b) => b.space === space);
    const live = Array<number>(slots).fill(0);
    profiles.set(space, live);
    for (const b of bs) {
      const active = new Set<number>();
      for (const v of values)
        if (v.id === b.id) {
          const end = Math.max(issues[v.from], ...v.readers.map((r) => issues[r]));
          for (let k = issues[v.from]; k <= end; k++) active.add(k);
        }
      for (const k of active) live[k] += b.bytes;
    }
    const allocated = bs.reduce((n, b) => n + b.bytes, 0);
    requireTir(Number.isSafeInteger(allocated), "Unsafe allocation total");
    return { space, allocated, peak: Math.max(...live) };
  });
  return {
    f,
    buffers,
    local,
    values,
    incoming,
    outgoing,
    lanes: [...lanes.keys()],
    issues,
    dependencies,
    causes,
    profiles,
    fixed,
    slots,
    peaks,
    read,
    write,
    overlap,
    repeated,
  };
}
