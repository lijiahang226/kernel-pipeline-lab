import type { Action, Allocation } from "../viewer/tir.ts";
import { product, type Tensor } from "./expressions.ts";

type Region = { t: Tensor; start: number[]; extent: number[]; bytes: number };
type Run = [number, number];
export type Access = { id: string; runs: Run[] | null };

export function localAccess({ t, start, extent, bytes }: Region): Access | undefined {
  if (t.space === "GM") return;
  const id = t.id;
  if (bytes === t.bytes) return { id, runs: [[0, bytes]] };
  const shape = t.shape;
  // A leading slot may already have been split into its own allocation.
  const x = start.slice(-shape.length),
    size = extent.slice(-shape.length);
  const unit = t.bytes / product(shape);
  let axis = shape.length - 1,
    stride = unit;
  while (axis > 0 && size[axis] === shape[axis]) {
    stride *= shape[axis];
    axis--;
  }
  if (product(size.slice(0, axis)) > 32) return { id, runs: null };
  const runs: Run[] = [];
  function append(i: number, offset: number) {
    const base = offset * shape[i] + x[i];
    if (i === axis) {
      runs.push([base * stride, (base + size[i]) * stride]);
      return;
    }
    for (let n = 0; n < size[i]; n++) append(i + 1, base + n);
  }
  append(0, 0);
  return { id, runs };
}

export type CopyFootprint = [Access | undefined, Access | undefined];
export function partitionCopies(
  buffers: Allocation[],
  steps: Action[],
  copies: (CopyFootprint | undefined)[],
  next: number,
) {
  const uncertain = new Set<string>(),
    partial = new Set<string>(),
    cuts = new Map<string, Set<number>>();
  const capacity = new Map(buffers.map((b) => [b.id, b.bytes]));
  const definitions = new Map<string, number>();
  for (const [i, s] of steps.entries()) {
    if (s.kind !== "copy") {
      for (const id of [...s.reads, ...s.writes]) uncertain.add(id);
      continue;
    }
    const [from, to] = copies[i] ?? [];
    if (from?.runs?.length === 1 && to && buffers.find((b) => b.id === to.id)?.space === "L0B") {
      const [start, end] = from.runs[0],
        covered = definitions.get(from.id + ":" + start);
      if (covered !== undefined && covered < end) {
        uncertain.add(from.id);
        s.programNote =
          "L1 panel includes bytes without a known writer. Check padding. Dependencies use the whole allocation.";
      }
    }
    if (to?.runs)
      for (const [start, end] of to.runs) {
        const key = to.id + ":" + start;
        definitions.set(key, Math.max(end, definitions.get(key) ?? 0));
      }
    for (const a of copies[i] ?? []) {
      if (!a) continue;
      const { id, runs } = a;
      const bytes = capacity.get(id)!;
      if (runs?.length === 1 && runs[0][0] === 0 && runs[0][1] === bytes) continue;
      partial.add(id);
      if (!runs) {
        uncertain.add(id);
        continue;
      }
      if (!cuts.has(id)) cuts.set(id, new Set([0, bytes]));
      for (const [start, end] of runs) {
        cuts.get(id)!.add(start);
        cuts.get(id)!.add(end);
      }
    }
  }
  const split = new Map<string, (Allocation & { offset: number })[]>();
  let total = buffers.length;
  for (const b of buffers) {
    const points = cuts.get(b.id);
    if (
      !points ||
      uncertain.has(b.id) ||
      points.size > 32 ||
      total + points.size - 2 > 256 ||
      b.name.length > 200
    )
      continue;
    const offsets = [...points].sort((a, b) => a - b);
    const parts = offsets.slice(1).map((end, j) => {
      const offset = offsets[j];
      return {
        ...b,
        id: "b" + next++,
        name: b.name + " [" + offset + ", " + end + ") B",
        sliceOf: b.id,
        offset,
        bytes: end - offset,
      };
    });
    split.set(b.id, parts);
    total += parts.length - 1;
  }
  const ids = (a: Access | undefined) => {
    if (!a || !split.has(a.id)) return;
    return split
      .get(a.id)!
      .filter((p) => a.runs!.some(([l, r]) => l <= p.offset && p.offset + p.bytes <= r))
      .map((p) => p.id);
  };
  for (const [i, fp] of copies.entries()) {
    if (!fp) continue;
    const s = steps[i],
      src = ids(fp[0]),
      dst = ids(fp[1]);
    // A precise subrange overwrites only those segments. An unsplit destination keeps the old conservative read.
    const retain = !dst && s.reads.includes(s.writes[0]);
    s.reads = [...(src ?? [s.reads[0]]), ...(retain ? s.writes : [])];
    if (dst) s.writes = dst;
  }
  return {
    buffers: buffers.flatMap<Allocation>((b) => split.get(b.id) ?? [b]),
    split: split.size,
    fallback: buffers.filter((b) => partial.has(b.id) && !split.has(b.id)).map((b) => b.name),
  };
}
