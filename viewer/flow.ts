import schema from "../spec/flow.schema.json" with { type: "json" };
import { union, intersect } from "./analysis.ts";
import { check, type Task, type Span } from "./trace.ts";
import { parsePipe, projectPipe, isInstruction, type PipeCapture } from "../collector/pipe.ts";

export interface BufferDef {
  id: string;
  bytes: number;
  offset: number;
  slots?: number;
  note: string;
}
export interface Step {
  id: string;
  title: string;
  pipe: string;
  reads: string[];
  writes: string[];
  updates?: string[];
  after?: string[];
  python: number;
  line: number;
  x: number;
  y: number;
  region?: string;
  bytes?: number;
  once?: number;
}
export interface Guard {
  protects?: string[];
  from: string;
  to: string;
  line: number;
  kind: "ready" | "reuse" | "order" | "drain";
  note: string;
}
export interface Flow {
  format: "kernel-pipeline/flow-0.1";
  name: string;
  kernel: string;
  origin: string;
  revision?: string;
  extraction?: { iteration: string; parameters: string; conditions: string[]; excluded?: number[] };
  file: string;
  sha256: string;
  generated: string;
  rows: number;
  tasks: number;
  context: string;
  columns: string[];
  buffers: BufferDef[];
  steps: Step[];
  guards: Guard[];
  capture?: PipeCapture;
  activity?: PipeCapture;
}
export interface Op {
  step: Step;
  row: number;
  index: number;
  start: number;
  end: number;
}
export interface Life {
  buffer: BufferDef;
  slot: number;
  producer: Op;
  readers: Op[];
  free: number;
  next?: Op;
}
export const isFlow = (x: unknown): x is Flow =>
  !!x && typeof x === "object" && "format" in x && x.format === "kernel-pipeline/flow-0.1";
function requireFlow(ok: unknown, why: string): asserts ok {
  if (!ok) throw Error("F06 · " + why);
}

const extent = (b: BufferDef) => b.offset + b.bytes * (b.slots ?? 1);
export function analyze(raw: unknown) {
  check(schema, raw, "$");
  const f = raw as Flow;
  requireFlow(f.revision || f.extraction, "Missing revision for manual map.");
  const buffers = new Map(f.buffers.map((b) => [b.id, b])),
    steps = new Map(f.steps.map((s) => [s.id, s]));
  requireFlow(
    buffers.size === f.buffers.length && steps.size === f.steps.length,
    "Use unique step and buffer IDs.",
  );
  for (const b of f.buffers)
    for (const other of f.buffers) {
      if (b !== other)
        requireFlow(
          extent(b) <= other.offset || extent(other) <= b.offset,
          "Represent aliased views as one allocation.",
        );
    }
  const owners = new Map<string, Step>(),
    links: { a: Step; b: Step; key: string }[] = [];
  const inputs = new Map<string, Step[]>(),
    seen = new Set<number>();
  let perRow = false;
  for (const s of f.steps) {
    requireFlow(
      s.x < f.columns.length && !f.steps.some((t) => t !== s && t.x === s.x && Math.abs(t.y - s.y) < 2),
      "Check layout of " + s.id,
    );
    requireFlow(!seen.has(s.line), "Duplicate generated line.");
    seen.add(s.line);
    requireFlow(!perRow || !s.once, "Task operations must precede row operations.");
    if (!s.once) perRow = true;
    requireFlow(
      (s.region === undefined) === (s.bytes === undefined) && (!["MTE2", "MTE3"].includes(s.pipe) || s.region),
      "Transfers require a region and byte count.",
    );
    requireFlow(new Set(s.reads).size === s.reads.length, "Duplicate input.");
    for (const key of s.reads) {
      const a = owners.get(key);
      requireFlow(a && a.x < s.x, "Missing or misplaced producer of " + key);
      links.push({ a, b: s, key });
    }
    for (const id of s.after ?? []) {
      const a = steps.get(id);
      requireFlow(a && a.x < s.x && seen.has(a.line), "Missing control predecessor.");
      links.push({ a, b: s, key: "condition" });
    }
    for (const key of s.writes) {
      requireFlow(buffers.has(key) && !owners.has(key), "Expected a single writer per buffer per row.");
      owners.set(key, s);
    }
    const updates = s.updates ?? [];
    requireFlow(new Set(updates).size === updates.length, "Duplicate in-place update.");
    for (const key of updates) {
      requireFlow(
        s.reads.includes(key) && !s.once && !owners.get(key)?.once,
        "In-place updates must read a per-iteration value.",
      );
      owners.set(key, s);
    }
    if (s.once)
      requireFlow(
        s.writes.every((key) => (buffers.get(key)?.slots ?? 1) === 1),
        "Shared values cannot rotate.",
      );
    if (s.region && s.pipe === "MTE2") {
      const list = inputs.get(s.region) ?? [];
      requireFlow(
        !list.length || (list[0].bytes === s.bytes && list[0].once === s.once),
        "One input region must identify the same bytes and scope.",
      );
      list.push(s);
      inputs.set(s.region, list);
    }
  }
  requireFlow(
    owners.size === buffers.size && perRow,
    "Expected one owner per buffer and at least one row operation.",
  );
  for (const g of f.guards) {
    const source = steps.get(g.from),
      target = steps.get(g.to);
    requireFlow(source && !seen.has(g.line), "Invalid guard at line " + g.line);
    if (g.kind === "drain") requireFlow(!target && g.to === "exit", "Use exit for a task drain.");
    else {
      requireFlow(target, "Unknown guard target.");
      const previous = f.steps.indexOf(source) >= f.steps.indexOf(target);
      requireFlow(
        !previous || (!source.once && !target.once && g.kind !== "ready"),
        "Invalid cross-row guard.",
      );
      if (g.kind === "reuse")
        requireFlow(
          previous && target.writes.some((k) => source.reads.includes(k)),
          "Expected a reader before reuse.",
        );
    }
    if (g.protects)
      requireFlow(
        g.kind === "reuse" && g.protects.every((k) => source.reads.includes(k) && buffers.has(k)),
        "Unknown protected input.",
      );
    seen.add(g.line);
  }
  const fixed: number[][] = [];
  const ops: Op[] = [],
    lives: Life[] = [],
    latest = new Map<string, Life>();
  const lanes = new Map<string, Op>(),
    prev = new Map<string, Op>(),
    byIteration = new Map<string, Op>();
  const slots = (key: string) => buffers.get(key)!.slots ?? 1;
  for (let row = 0; row < f.rows; row++) {
    const physical = (key: string) => key + "#" + (row % slots(key));
    for (const s of f.steps) {
      if (row && s.once) continue;
      const dependencies: Op[] = [];
      const prior = lanes.get(s.pipe);
      if (prior) dependencies.push(prior);
      for (const id of s.after ?? []) dependencies.push(prev.get(id)!);
      for (const key of s.reads) {
        const life = latest.get(physical(key))!;
        dependencies.push(life.producer);
        for (const reader of life.readers)
          if (s.updates?.includes(key) || reader.step.updates?.includes(key)) dependencies.push(reader);
      }
      const rotating: Op[] = [];
      for (const g of f.guards) {
        if (g.to !== s.id) continue;
        const key = g.kind === "reuse" ? s.writes.find((k) => steps.get(g.from)!.reads.includes(k)) : undefined;
        const from = key ? byIteration.get(g.from + "#" + (row - slots(key))) : prev.get(g.from);
        // A single-buffer reuse guard follows the slot rotation. Shared guards keep their original order.
        if (g.kind !== "drain" && from) {
          const follows =
            key &&
            (!g.protects || (g.protects.length === 1 && g.protects[0] === key)) &&
            latest.get(physical(key))?.readers.includes(from);
          (follows ? rotating : dependencies).push(from);
        }
      }
      fixed.push(dependencies.map((d) => d.index));
      dependencies.push(...rotating);
      for (const key of s.writes) {
        const last = latest.get(physical(key));
        if (last) dependencies.push(last.producer, ...last.readers);
      }
      // Unit slots encode precedence and lane order, with no device timing assumption.
      const start = Math.max(0, ...dependencies.map((d) => d.end));
      const op: Op = { step: s, row, index: ops.length, start, end: start + 1 };
      ops.push(op);
      byIteration.set(s.id + "#" + row, op);
      prev.set(s.id, op);
      lanes.set(s.pipe, op);
      for (const key of s.reads) {
        const life = latest.get(physical(key))!;
        life.readers.push(op);
        life.free = Math.max(life.free, op.end);
      }
      for (const key of s.writes) {
        const last = latest.get(physical(key));
        if (last) last.next = op;
        const life: Life = {
          buffer: buffers.get(key)!,
          slot: row % slots(key),
          producer: op,
          readers: [],
          free: op.end,
        };
        lives.push(life);
        latest.set(physical(key), life);
      }
    }
  }
  const end = Math.max(...ops.map((o) => o.end));
  const active = Array.from({ length: end }, (_, i) =>
    lives.reduce((n, l) => n + (l.producer.start <= i && i < l.free ? l.buffer.bytes : 0), 0),
  );
  const repeated = [...inputs].filter(([, list]) => list.length > 1);
  const shared = f.steps.filter((s) => s.once && s.pipe === "MTE2" && s.region);
  const bytes = (pipe: string) => ops.reduce((n, o) => n + (o.step.pipe === pipe ? (o.step.bytes ?? 0) : 0), 0);
  const ubEnd = Math.max(...f.buffers.map(extent));
  for (const [name, data] of [
    ["capture", f.capture],
    ["activity", f.activity],
  ] as const) {
    if (data === undefined) continue;
    const file = parsePipe(data);
    const counts = new Map<string, number>();
    for (const r of file.records) {
      const count = (counts.get(r.core) ?? 0) + 1;
      requireFlow(count <= 4096, "Use the standalone timeline for captures over 4,096 records per subcore.");
      counts.set(r.core, count);
    }
    requireFlow(
      file.kernel === f.kernel && (name === "capture") === isInstruction(file),
      "Device kernel or timeline kind differs.",
    );
    if (name === "capture") {
      requireFlow(file.generatedSha256 === f.generated, "Generated source SHA-256 differs.");
      const other = new Set(f.extraction?.excluded);
      requireFlow(
        !file.records.some((r) => r.line && other.has(r.line)),
        "Device instructions include a different SIMD branch.",
      );
    }
  }
  if (f.capture && f.activity)
    requireFlow(f.capture.artifactSha256 === f.activity.artifactSha256, "Device artifacts differ.");
  return {
    f,
    buffers,
    steps,
    owners,
    links,
    lives,
    fixed,
    ops,
    end,
    active,
    peak: Math.max(...active),
    ubEnd,
    repeated,
    shared,
    input: bytes("MTE2"),
    output: bytes("MTE3"),
    saved: shared.reduce((n, s) => n + s.bytes!, 0) * (f.rows - 1),
  };
}
export type Analysis = ReturnType<typeof analyze>;
export function activityOf(events: Task[]) {
  const ranges = (fn: (e: Task) => boolean) => union(events.filter(fn).map((e) => [e.begin, e.end]));
  const vector = ranges((e) => e.step === "compute");
  const transfers = ranges((e) => e.step === "load" || e.step === "store");
  const both = intersect(vector, transfers);
  const span = (arr: Span[]) => arr.reduce((n, [a, b]) => n + b - a, 0);
  const waits = events
    .filter((e) => e.opcode?.startsWith("WAIT_"))
    .sort((a, b) => b.end - b.begin - (a.end - a.begin));
  return { both, overlap: span(both), compute: span(vector), transfer: span(transfers), waits };
}
export function deviceEvents(file: PipeCapture) {
  const events = projectPipe(file).runs[0].events;
  const cores = new Map<string, Task[]>();
  for (const e of events) {
    if (!cores.has(e.core)) cores.set(e.core, []);
    cores.get(e.core)!.push(e);
  }
  for (const values of cores.values()) values.sort((a, b) => a.begin - b.begin);
  return cores;
}

export function waitSites(cores: Map<string, Task[]>) {
  const byLine = new Map<number, { line: number; count: number; longest: Task }>();
  for (const events of cores.values()) {
    for (const event of events) {
      const line = event.location?.line;
      if (!line || !event.opcode?.startsWith("WAIT_")) continue;
      const group = byLine.get(line);
      if (!group) byLine.set(line, { line, count: 1, longest: event });
      else {
        group.count++;
        if (event.end - event.begin > group.longest.end - group.longest.begin) group.longest = event;
      }
    }
  }
  return [...byLine.values()].sort(
    (a, b) => b.longest.end - b.longest.begin - (a.longest.end - a.longest.begin) || a.line - b.line,
  );
}
