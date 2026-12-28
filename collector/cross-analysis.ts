import { scheduleCross } from "./cross-schedule.ts";
import type { CrossResult } from "./cross-source.ts";
import { timingMargin, type Constraint } from "../viewer/slack.ts";
import { union, intersect, duration } from "../viewer/analysis.ts";
import type { Span } from "../viewer/trace.ts";

export function crossPath(r: CrossResult) {
  const { steps, order, elapsed } = r;
  const incoming = steps.map((s) => {
    const edges: Constraint[] = s.deps.map((from) => ({
      from,
      lag: 0,
      reason: steps[from].queue === s.queue ? "Queue" : "Dependency",
    }));
    if (s.previousGM >= 0) edges.push({ from: s.previousGM, lag: 0, reason: "HBM queue" });
    for (const from of s.signals)
      edges.push({ from, lag: s.cross ? r.rates.sync : 0, reason: s.cross ? "Handoff" : "Flag" });
    return edges;
  });
  const { slack, tight } = timingMargin(
    steps.map((s) => [s.start, s.end]),
    order,
    incoming,
    elapsed,
  );
  const chain: number[] = [];
  let handoff = 0;
  let cursor = order.find((i) => steps[i].end === elapsed);
  while (cursor !== undefined) {
    chain.push(cursor);
    const edge: Constraint | undefined = tight[cursor][0];
    handoff += edge?.lag ?? 0;
    cursor = edge?.from;
  }
  chain.reverse();
  const active = union(steps.filter((s) => s.work > 0).map((s) => [s.start, s.end]));
  const waits = steps.filter((s) => s.cross && s.stall > 0);
  const blocked = union(waits.map((s): Span => [s.ready, s.start]));
  const masked = duration(intersect(blocked, active));
  const covered = steps.map((s) => (s.stall > 0 ? duration(intersect([[s.ready, s.start]], active)) : 0));
  return { chain, handoff, slack, tight, masked, covered };
}
export type CrossPath = ReturnType<typeof crossPath>;

export const scenarios = [
  "Baseline",
  "Vector rate +20%",
  "Cube rate +20%",
  "HBM bandwidth +20%",
  "Transfer bytes −20%",
  "Handoff latency 0 ns",
];
export function crossTrials(r: CrossResult) {
  const rates = r.rates;
  const run = (change: Partial<typeof rates>, volume = 1) =>
    scheduleCross(r.steps, { ...rates, ...change }, { volume, allowIdle: true }).elapsed;
  return [
    r.elapsed,
    run({ vector: rates.vector * 1.2 }),
    run({ cube: rates.cube * 1.2 }),
    run({ hbm: rates.hbm * 1.2 }),
    run({}, 0.8),
    run({ sync: 0 }),
  ];
}

export function compareScope(a: CrossResult, b: CrossResult) {
  if (a.chip !== b.chip || a.block !== b.block || JSON.stringify(a.rates) !== JSON.stringify(b.rates))
    throw Error("Use the same chip, rates and block in both versions.");
  if (JSON.stringify(a.tensors) !== JSON.stringify(b.tensors))
    throw Error(
      "Tensor shapes or types differ. Check the selected entries and shared inputs before comparing.",
    );
  return a.blocks === b.blocks;
}

export function blockWork(r: CrossResult) {
  let hbm = 0,
    local = 0,
    cube = 0,
    vector = 0,
    ops = 0;
  for (const s of r.steps) {
    if (s.kind === "gm") hbm += s.work;
    if (s.kind === "move") local += s.work;
    if (s.kind === "cube") cube += s.work;
    if (s.kind === "vector") vector += s.work;
    if (s.work || s.kind === "scalar") ops++;
  }
  return { ops, hbm, local, cube, vector };
}

export async function crossGrid(
  selected: CrossResult,
  simulate: (i: number) => CrossResult,
  progress: (count: number, total: number) => void = () => {},
  alive: () => boolean = () => true,
) {
  const width = selected.rates.cores,
    blocks = selected.blocks;
  const rows = Array.from({ length: width }, (_, id) => ({
    id,
    count: 0,
    active: 0,
    elapsed: 0,
    longest: -1,
    peak: -1,
    hbm: 0,
    local: 0,
    cube: 0,
    vector: 0,
    ops: 0,
    compute: 0,
    movement: 0,
    wait: 0,
    variants: scenarios.map(() => 0),
  }));
  const lastWave = Math.floor((blocks - 1) / width) * width;
  let tailBusy = 0,
    tailMax = 0,
    tailCount = 0;
  const assumptions = new Set<string>();
  let lastUpdate = performance.now();
  for (let i = 0; i < blocks; i++) {
    if (!alive()) return null;
    try {
      const r = i === selected.block ? selected : simulate(i);
      if (r.blocks !== blocks || r.block !== i || r.chip !== selected.chip || r.rates.cores !== width)
        throw Error("Inconsistent launch during grid expansion.");
      for (const key of r.scenarios) assumptions.add(key);
      const row = rows[i % width];
      row.count++;
      if (r.elapsed > 0) row.active++;
      if (row.peak < r.elapsed) {
        row.longest = i;
        row.peak = r.elapsed;
      }
      row.elapsed += r.elapsed;
      row.compute += r.compute;
      row.movement += r.movement;
      row.wait += r.crossWait;
      const work = blockWork(r);
      for (const k of ["ops", "hbm", "local", "cube", "vector"] as const) row[k] += work[k];
      crossTrials(r).forEach((t, j) => (row.variants[j] += t));
      if (i >= lastWave) {
        tailBusy += r.elapsed;
        tailMax = Math.max(tailMax, r.elapsed);
        if (r.elapsed > 0) tailCount++;
      }
    } catch (error) {
      throw Error("Block " + i + " · " + (error as Error).message, { cause: error });
    }
    if (performance.now() - lastUpdate >= 30) {
      progress(i + 1, blocks);
      await new Promise((resolve) => setTimeout(resolve, 0));
      lastUpdate = performance.now();
    }
  }
  if (!alive()) return null;
  const variants = scenarios.map((_, j) => Math.max(...rows.map((row) => row.variants[j])));
  const full = variants[0];
  const active = rows.filter((row) => row.elapsed > 0);
  const busy = active.reduce((sum, row) => sum + row.elapsed, 0);
  const mean = active.length ? busy / active.length : 0;
  const min = active.length ? Math.min(...active.map((row) => row.elapsed)) : 0;
  const slowest = active.filter((row) => Math.abs(full - row.elapsed) <= 1e-8).map((row) => row.id);
  return {
    rows,
    blocks,
    width,
    full,
    variants,
    active: active.length,
    mean,
    min,
    slowest,
    tailCount,
    assumptions: [...assumptions],
    occupancy: full ? (100 * busy) / (full * width) : null,
    spread: full ? (100 * (full - min)) / full : null,
    tail: full - mean,
    lastWavePct: tailMax ? (100 * tailBusy) / (tailMax * width) : null,
  };
}
export type CrossGrid = NonNullable<Awaited<ReturnType<typeof crossGrid>>>;
