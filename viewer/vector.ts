export const units = ["Mask", "Load", "Math", "Reduce", "Shuffle", "Convert", "Store", "Fence"] as const;
export type Unit = (typeof units)[number];

export interface Instruction {
  op: string;
  unit: Unit;
  line: number;
  inputs: number[];
  out?: string;
  mutable?: string;
  path?: string;
  lanes?: number;
  active?: number;
  ub?: string;
  offset?: number;
  span?: number;
  bytes?: number;
}
export interface VectorProgram {
  dialect: "VMI" | "SIMD" | "Parallel";
  code: Instruction[];
  note?: string;
}
export function validateProgram(p: VectorProgram, buffers: Map<string, { space: string; bytes: number }>) {
  for (const [i, t] of p.code.entries()) {
    if (
      t.inputs.some((j) => j >= i || ["Store", "Fence"].includes(p.code[j].unit)) ||
      new Set(t.inputs).size !== t.inputs.length ||
      (t.active !== undefined && (!t.lanes || t.active > t.lanes)) ||
      Boolean(t.ub) !== ["Store", "Load"].includes(t.unit) ||
      (t.ub && buffers.get(t.ub)?.space !== "UB") ||
      (t.ub && t.offset !== undefined && t.offset + t.span! > buffers.get(t.ub)!.bytes) ||
      (!t.ub && (t.offset !== undefined || t.bytes !== undefined || t.span !== undefined)) ||
      (t.offset !== undefined) !== (t.span !== undefined)
    )
      throw Error("Invalid Vector instruction #" + (i + 1));
  }
}

type Reason = "Value" | "UB read" | "Reuse" | "Overwrite" | "Fence";
export function analyzeVector(p: VectorProgram) {
  const { code } = p;
  const deps = code.map(() => new Map<number, Reason>()),
    users = code.map(() => [] as number[]);
  const slots: number[] = [],
    next = new Map<Unit, number>();
  const memory = new Map<string, number[]>(),
    mutable = new Map<string, number>();
  let fence = -1,
    stop = 0,
    read = 0,
    write = 0,
    unknownRead = 0,
    unknownWrite = 0,
    active = 0,
    lanes = 0,
    unknownMasks = 0;
  for (const [i, t] of code.entries()) {
    const d = deps[i];
    if (fence >= 0) d.set(fence, "Fence");
    if (t.unit === "Fence") {
      for (let j = Math.max(0, fence); j < i; j++) d.set(j, "Fence");
      fence = i;
    }
    if (t.mutable) {
      const prior = mutable.get(t.mutable);
      if (prior !== undefined) {
        d.set(prior, "Overwrite");
        for (const j of users[prior]) if (code[j].inputs.includes(prior)) d.set(j, "Reuse");
      }
      mutable.set(t.mutable, i);
    }
    if (t.ub) {
      const store = t.unit === "Store";
      if (store) {
        if (t.bytes === undefined) unknownWrite++;
        else write += t.bytes;
      } else {
        if (t.bytes === undefined) unknownRead++;
        else read += t.bytes;
      }
      const prev = memory.get(t.ub) ?? [];
      // Walk back to the last covering write. Disjoint slices never impose a memory edge.
      let ranges = t.offset === undefined ? undefined : [[t.offset, t.offset + t.span!]];
      for (let k = prev.length - 1; k >= 0; k--) {
        const j = prev[k],
          a = code[j],
          priorStore = a.unit === "Store";
        if (!store && !priorStore) continue;
        const start = a.offset,
          end = start === undefined ? 0 : start + a.span!;
        if (a.bytes === 0 || t.bytes === 0) continue;
        if (start !== undefined && ranges && !ranges.some(([x, y]) => x < end && start < y)) continue;
        d.set(j, store ? (priorStore ? "Overwrite" : "Reuse") : "UB read");
        if (priorStore && ranges && start !== undefined) {
          ranges = ranges.flatMap(([x, y]) =>
            [
              [x, Math.min(start, x)],
              [Math.max(end, x), y],
            ].filter(([l, r]) => l < r),
          );
          if (!ranges.length) break;
        }
      }
      prev.push(i);
      memory.set(t.ub, prev);
    }
    if (["Math", "Reduce", "Convert", "Shuffle"].includes(t.unit)) {
      if (!t.lanes || t.active === -1) unknownMasks++;
      else {
        lanes += t.lanes;
        active += t.active ?? t.lanes;
      }
    }
    for (const j of t.inputs) d.set(j, "Value");
    let start = next.get(t.unit) ?? 0;
    for (const j of d.keys()) {
      users[j].push(i);
      start = Math.max(start, slots[j] + 1);
    }
    slots.push(start);
    next.set(t.unit, start + 1);
    stop = Math.max(stop, start + 1);
  }
  const live = Array(stop + 1).fill(0) as number[];
  const ends = code.map((t, i) => {
    let end = slots[i];
    for (const j of users[i]) if (code[j].inputs.includes(i)) end = Math.max(end, slots[j]);
    if (t.unit !== "Store" && t.unit !== "Fence") {
      live[slots[i]]++;
      live[end + 1]--;
    }
    return end;
  });
  let n = 0,
    peak = 0;
  for (const diff of live) {
    n += diff;
    peak = Math.max(peak, n);
  }
  return {
    code,
    deps,
    users,
    slots,
    stop,
    ends,
    read,
    write,
    unknownRead,
    unknownWrite,
    lanes,
    active,
    unknownMasks,
    peak,
  };
}
