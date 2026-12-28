import { duration, internalGaps, intersect, union } from "./analysis.ts";
import type { Span } from "./trace.ts";
import type { analyzeTir } from "./tir.ts";
import { chips, profile } from "../collector/source-settings.ts";

export const engines = [
  "Cube · MTE2",
  "Cube · MTE1",
  "Cube · CUBE",
  "Cube · FIXP",
  "Vector · MTE2",
  "Vector · VECTOR",
  "Vector · MTE3",
];
export type GridPath = { blocks: number[]; tasks: number[][]; peakUB?: number };
const initial = profile(chips[0]);
export const settings = {
  cube: ["Cube TFLOP/s", initial.cube, 1, 10000],
  vector: ["Vector TFLOP/s", initial.vector, 1, 1000],
  hbm: ["HBM GB/s", initial.hbm, 1, 100000],
  local: ["Local GB/s / block", 210, 1, 10000],
  cubeUse: ["Cube efficiency %", 65, 1, 100],
  vectorUse: ["Vector efficiency %", 60, 1, 100],
  gmUse: ["HBM efficiency %", 70, 1, 100],
  issue: ["Issue ns / op", 42, 0, 10000],
  sync: ["Handoff ns", 60, 0, 10000],
  cores: ["Cube groups", initial.cores, 1, 512],
} as const;
export type Rates = Record<keyof typeof settings, number>;
export function roughTime(ns: number | null) {
  if (ns === null) return "—";
  if (ns > 0 && ns < 1) return "<1 ns";
  return ns < 1000 ? Math.round(ns) + " ns" : Number((ns / 1000).toPrecision(2)) + " µs";
}
export const keys = Object.keys(settings) as (keyof Rates)[];
export function ratesFor(chip: string, override?: Partial<Rates>): Rates {
  const a = Object.fromEntries(keys.map((k) => [k, settings[k][1]])) as Rates;
  Object.assign(a, profile(chip));
  for (const key of keys) {
    const x = override?.[key];
    if (
      typeof x === "number" &&
      Number.isFinite(x) &&
      x >= settings[key][2] &&
      x <= settings[key][3] &&
      (key !== "cores" || Number.isInteger(x))
    )
      a[key] = x;
  }
  return a;
}

// Compact rows keep only scheduling costs. Resource tags distinguish local DMA from GM on the same pipe.
export const resource = { gm: 0, local: 1, bridge: 2, cube: 3, vector: 4, direct: 5 };
export function costs(m: ReturnType<typeof analyzeTir>) {
  return m.f.steps.map((s, i) => {
    const lane = engines.indexOf(s.role + " · " + s.pipe);
    const deps = m.dependencies[i];
    if (s.kind === "copy")
      return [
        lane,
        s.region ? resource.gm : s.bridge ? resource.bridge : resource.local,
        s.bytes!,
        0,
        ...deps,
      ];
    if (s.kind === "gemm") {
      const dtype = m.buffers.get(s.reads[0])!.dtype;
      if (!["float16", "bfloat16", "float32"].includes(dtype))
        throw Error("Unsupported Cube dtype for timing.");
      const [rows, cols, k] = s.dims!;
      const work = 2 * rows * cols * k * (dtype === "float32" ? 2 : 1);
      return [lane, resource.cube, work, 0, ...deps];
    }
    if (!s.vectorWork) throw Error("Reopen the Python source to count vector work.");
    if (s.direct) return [lane, resource.direct, s.vectorWork[0], s.vectorWork[1] ?? 0, ...s.direct, ...deps];
    return [lane, resource.vector, s.vectorWork[0], s.vectorWork[1] ?? 0, ...deps];
  });
}
export function validGrid(grid: GridPath[], blocks: number) {
  const seen = new Set<number>();
  let total = 0;
  for (const path of grid) {
    for (const i of path.blocks) {
      if (i >= blocks || seen.has(i)) return false;
      seen.add(i);
    }
    total += path.tasks.length;
    if (total > 4096) return false;
    for (const [i, [lane, r, a, b, ...deps]] of path.tasks.entries()) {
      if (r === resource.direct) {
        const bytes = deps.shift()! + deps.shift()!;
        if (!Number.isSafeInteger(bytes) || bytes <= 0) return false;
      }
      if (
        lane >= engines.length ||
        r > resource.direct ||
        !(a + b) ||
        !Number.isSafeInteger(a + b) ||
        (r === resource.cube) !== (lane === 2) ||
        (r === resource.vector || r === resource.direct) !== (lane === 5) ||
        (r !== resource.vector && r !== resource.direct && b > 0) ||
        deps.some((x) => x >= i)
      )
        return false;
    }
  }
  return true;
}
function fraction(n: number, d: number) {
  return d ? (100 * n) / d : null;
}
function paired(compute: Span[], moves: Span[]) {
  const c = union(compute),
    m = union(moves),
    gaps = internalGaps(c);
  const active = duration(c),
    transfer = duration(m),
    gap = duration(gaps),
    overlap = duration(intersect(c, m));
  return {
    active,
    transfer,
    gap,
    overlap,
    gaps,
    overlapPct: active ? fraction(overlap, transfer) : null,
    gapPct: fraction(gap, active + gap),
  };
}
export function schedule(tasks: number[][], r: Rates, mixed: boolean, trial?: { op: number; scale: number }) {
  const width = r.cores * (mixed ? 1 : 2);
  const cube = (r.cube * 1000 * r.cubeUse) / 100 / r.cores;
  const vector = (r.vector * 1000 * r.vectorUse) / 100 / (r.cores * 2) / 2;
  const gm = (r.hbm * r.gmUse) / 100 / width;
  const spans: Span[] = [],
    waiting: number[] = [],
    blockers: number[] = [],
    queue: number[] = [],
    work: number[][] = [];
  const lanes = engines.map(() => 0);
  const memory: Span[] = [];
  const transfers: Span[] = [];
  let read = 0,
    write = 0;
  for (const [i, [lane, kind, a, b, ...deps]] of tasks.entries()) {
    const direct = kind === resource.direct;
    const load = direct ? deps.shift()! : 0,
      store = direct ? deps.shift()! : 0;
    read += load;
    write += store;
    const blocker = deps.reduce((x, y) => (x < 0 || spans[y][1] > spans[x][1] ? y : x), -1);
    const ready = Math.max(lanes[lane], blocker < 0 ? 0 : spans[blocker][1]);
    const rate =
      kind === resource.gm
        ? gm
        : kind === resource.cube
          ? cube
          : kind === resource.vector || direct
            ? vector
            : r.local;
    const cost = (n: number) => (n ? r.issue + n / rate + (kind === resource.bridge ? r.sync : 0) : 0);
    const scale = trial?.op === i ? trial.scale : 1;
    const times = [cost(a) * scale, cost(b) * scale];
    work.push(times);
    const length = Math.max(...times, direct ? (r.issue + (load + store) / gm) * scale : 0);
    let start = ready;
    if (kind === resource.gm || direct) {
      // Reserve one fair bandwidth share per block. Fill holes before a later reservation.
      for (const [from, to] of memory) {
        if (start + length <= from) break;
        if (start < to) start = to;
      }
      memory.push([start, start + length]);
      memory.sort((x, y) => x[0] - y[0]);
      if (!direct) {
        transfers.push([start, start + length]);
        if (lane === 0 || lane === 4) read += a;
        else write += a;
      }
    }
    waiting.push(lanes[lane] ? ready - lanes[lane] : 0);
    blockers.push(blocker);
    queue.push(start - ready);
    spans.push([start, start + length]);
    lanes[lane] = start + length;
  }
  const roles = (["Cube", "Vector 0", "Vector 1"] as const).map((role, j) => {
    const compute: Span[] = [],
      moves: Span[] = [];
    for (const [i, [lane, kind]] of tasks.entries()) {
      if ((j === 0) !== lane < 4) continue;
      if (kind === resource.cube || kind === resource.vector || kind === resource.direct) {
        const time = work[i][Math.max(0, j - 1)];
        if (time) compute.push([spans[i][0], spans[i][0] + time]);
      }
      if (lane === 0 || lane === 4 || lane === 6) moves.push(spans[i]);
    }
    return { role, ...paired(compute, moves) };
  });
  const overall = paired(
    spans.filter((_, i) => [2, 5].includes(tasks[i][0])),
    transfers,
  );
  const transferInGaps = duration(intersect(overall.gaps, union(transfers)));
  const longest = waiting.reduce((p, w, i) => (w > waiting[p] ? i : p), 0);
  const stalled = union(
    spans.flatMap(([s], i) => (waiting[i] ? [[s - queue[i] - waiting[i], s - queue[i]] as Span] : [])),
  );
  return {
    spans,
    waiting,
    queue,
    blockers,
    work,
    end: Math.max(...lanes),
    read,
    write,
    roles,
    overall,
    transferInGaps,
    longest,
    wait: duration(stalled),
  };
}
export function estimate(m: ReturnType<typeof analyzeTir>, rates?: Partial<Rates>) {
  const f = m.f,
    src = f.source!;
  const r = ratesFor(src.chip, rates),
    mixed = src.mode === "MixedKernel" || f.steps.some((s) => s.role === "Cube");
  const tasks = costs(m);
  const plan = schedule(tasks, r, mixed);
  const grid = src.grid ?? [];
  const every = new Map<number, typeof plan>([[f.block, plan]]);
  for (const path of grid) {
    const p = schedule(path.tasks, r, mixed);
    for (const b of path.blocks) if (b !== f.block) every.set(b, p);
  }
  const complete = every.size === f.blocks;
  const width = r.cores * (mixed ? 1 : 2);
  const rows = Array.from({ length: Math.min(f.blocks, width) }, (_, i) => ({
    id: i,
    active: [0, 0, 0],
    end: 0,
    traffic: 0,
    blocks: [] as number[],
  }));
  for (const [id, p] of every) {
    const row = rows[id % width];
    row.blocks.push(id);
    row.end += p.end;
    row.traffic += p.read + p.write;
    p.roles.forEach((v, j) => (row.active[j] += v.active));
  }
  const spread = (a: number[]) =>
    complete && a.length > 1 ? fraction(Math.max(...a) - Math.min(...a), Math.max(...a)) : null;
  const full = complete ? Math.max(...rows.map((p) => p.end)) : null;
  const busy = rows.filter((p) => p.end > 0);
  const activeCount = complete ? busy.length : null;
  const activeSpread = spread(busy.map((p) => p.end));
  const activeTrafficSpread = spread(busy.map((p) => p.traffic));
  const slowest = full === null ? [] : busy.filter((p) => Math.abs(p.end - full) <= 1e-8).map((p) => p.id);
  const blockPeak = m.peaks.find((p) => p.space === "UB")?.peak ?? 0;
  const gridPeak =
    complete && grid.every((g) => g.peakUB !== undefined)
      ? Math.max(blockPeak, ...grid.map((g) => g.peakUB!))
      : null;
  const peakBlocks =
    gridPeak === null
      ? []
      : [
          ...(blockPeak === gridPeak ? [f.block] : []),
          ...grid.flatMap((g) => (g.peakUB === gridPeak ? g.blocks : [])),
        ].sort((a, b) => a - b);
  const groups = plan.roles.map(({ role }, i) => ({ role, spread: spread(rows.map((p) => p.active[i])) }));
  return {
    r,
    plan,
    tasks,
    complete,
    mixed,
    full,
    covered: every.size,
    rows,
    groups,
    width,
    activeCount,
    activeSpread,
    activeTrafficSpread,
    slowest,
    gridPeak,
    peakBlocks,
    activePct: activeCount === null ? null : (100 * activeCount) / width,
    spread: spread(rows.map((p) => p.end)),
    trafficSpread: spread(rows.map((p) => p.traffic)),
  };
}
export type Estimate = ReturnType<typeof estimate>;
export function estimateBrief(m: ReturnType<typeof analyzeTir>, rates?: Partial<Rates>) {
  if (!m.f.source || !m.f.source.grid) return;
  const {
    r,
    plan,
    full,
    groups,
    spread,
    trafficSpread,
    covered,
    activeCount,
    width,
    activeSpread,
    activePct,
    slowest,
    gridPeak,
    peakBlocks,
  } = estimate(m, rates);
  const metrics = ({ gaps, ...v }: ReturnType<typeof paired>) => v;
  return {
    basis:
      "Rough estimates in ns from source and chip assumptions only. Use for relative comparisons. Block overlap uses GM only. Per-role overlap uses MTE2/MTE3. Wait is modeled dependency delay across pipes after first issue. No device measurements.",
    settings: r,
    gridNs: full,
    blockNs: plan.end,
    covered,
    totalBlocks: m.f.blocks,
    selectedBlock: m.f.block,
    activeGroups: activeCount,
    capacity: width,
    activeGroupSharePct: activePct,
    activeGroupSpreadPct: activeSpread,
    slowestGroups: slowest,
    gridMaxLiveUBBytes: gridPeak,
    peakBlocks,
    scope:
      "Active groups have modeled work. Share counts groups assigned work regardless of busy time. Legacy timeSpreadPct includes idle launched groups. Buffer details and engine metrics cover the selected block.",
    block: metrics(plan.overall),
    roles: plan.roles.map(metrics),
    dependencyWaitNs: plan.wait,
    gmInGapsNs: plan.transferInGaps,
    longestDelay: plan.wait
      ? {
          op: plan.longest + 1,
          pythonLine: m.f.steps[plan.longest].line,
          delayNs: plan.waiting[plan.longest],
        }
      : undefined,
    computeSpreadPct: groups,
    timeSpreadPct: spread,
    trafficSpreadPct: trafficSpread,
  };
}
