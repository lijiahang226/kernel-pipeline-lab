import { engines, estimate, resource, schedule, settings, type Estimate, type Rates } from "./estimate.ts";
import { timingMargin, type Constraint } from "./slack.ts";
import type { analyzeTir } from "./tir.ts";
type Model = ReturnType<typeof analyzeTir>;
export type Analyzed = { model: Model; t: Estimate; label: string };

export function criticalPath({ plan, tasks }: Pick<Estimate, "plan" | "tasks">, model?: Model) {
  const { spans, end } = plan;
  const close = (a: number, b: number) =>
    Math.abs(a - b) <= Math.max(1e-8, Math.max(a, b) * Number.EPSILON * 64);
  const incoming = spans.map(() => new Map<number, string[]>());
  const constraints = spans.map(() => [] as Constraint[]);
  function link(i: number, prev: number | undefined, kinds: string[]) {
    if (prev === undefined) return;
    constraints[i].push({ from: prev, lag: 0, reason: kinds.join(" + ") });
    if (!close(spans[prev][1], spans[i][0])) return;
    incoming[i].set(prev, [...new Set([...(incoming[i].get(prev) ?? []), ...kinds])]);
  }
  const lanes = new Map<number, number>();
  for (const [i, [lane, kind, , , ...deps]] of tasks.entries()) {
    if (kind === resource.direct) deps.splice(0, 2);
    for (const prev of deps) link(i, prev, [...(model?.causes[i].get(prev) ?? ["Dependency"])]);
    link(i, lanes.get(lane), ["Engine"]);
    lanes.set(lane, i);
  }
  // Fill-in reservations can put a later source operation before an earlier one on the GM timeline.
  const order = spans.map((_, i) => i).sort((a, b) => spans[a][0] - spans[b][0] || a - b);
  let gm: number | undefined;
  for (const i of order)
    if (tasks[i][1] === resource.gm || tasks[i][1] === resource.direct) {
      link(i, gm, ["GM queue"]);
      gm = i;
    }
  const { slack } = timingMargin(spans, order, constraints, end);
  const ends = order.filter((i) => close(spans[i][1], end));
  const all = new Set(ends);
  for (const i of order.reverse()) if (all.has(i)) for (const j of incoming[i].keys()) all.add(j);
  const pieces = engines.map(() => 0);
  const chain: number[] = [];
  let i: number | undefined = ends[0];
  while (i !== undefined) {
    chain.push(i);
    pieces[tasks[i][0]] += spans[i][1] - spans[i][0];
    i = incoming[i].keys().next().value;
  }
  chain.reverse();
  const ns = pieces.reduce((a, b) => a + b, 0);
  if (!close(ns, end)) throw Error("Cannot reconcile the modeled critical path.");
  const links = chain.map((op, j) => ({
    op,
    reasons: j ? incoming[op].get(chain[j - 1])! : [],
    ties: incoming[op].size,
  }));
  return { all, chain, links, incoming, pieces, ns, ends, slack };
}

export function peakDetails(m: Model, space = "UB") {
  const scope = m.peaks.find((p) => p.space === space);
  const curve = m.profiles.get(space) ?? [];
  const slots = curve.flatMap((size, i) => (size && size === scope?.peak ? [i] : []));
  const slot = slots[0] ?? null;
  const buffers =
    slot === null
      ? []
      : m.local
          .filter((b) => b.space === space)
          .flatMap((b) => {
            const values = m.values.filter(
              (v) =>
                v.id === b.id &&
                m.issues[v.from] <= slot &&
                Math.max(m.issues[v.from], ...v.readers.map((j) => m.issues[j])) >= slot,
            );
            if (!values.length) return [];
            const ops = [...new Set(values.flatMap((v) => [v.from, ...v.readers]))].sort((a, b) => a - b);
            return [
              {
                name: b.name,
                bytes: b.bytes,
                id: b.id,
                ops,
                lines: [...new Set(ops.map((i) => m.f.steps[i].line).filter((n) => n !== undefined))],
              },
            ];
          });
  return { allocated: scope?.allocated ?? 0, peak: scope?.peak ?? 0, curve, slots, slot, buffers };
}

export function coverage(m: Model, t: Estimate) {
  const f = m.f,
    src = f.source!;
  const counts: Record<string, number> = {};
  for (const edges of m.causes)
    for (const kinds of edges.values()) for (const kind of kinds) counts[kind] = (counts[kind] ?? 0) + 1;
  return {
    block: f.block,
    covered: t.covered,
    blocks: f.blocks,
    stop: t.complete ? undefined : (src.gridStop ?? "Partial grid · cause unavailable"),
    templates: src.grid?.length ?? 0,
    idleBlocks: src.grid?.reduce((n, p) => n + (p.tasks.length ? 0 : p.blocks.length), 0) ?? 0,
    activeGroups: t.activeCount,
    capacity: t.width,
    slowestGroups: t.slowest,
    activeSpreadPct: t.activeSpread,
    gridMaxLiveUBBytes: t.gridPeak,
    peakBlocks: t.peakBlocks,
    pipelines: src.pipelines ?? null,
    stageOffsets: [...new Set(f.steps.flatMap((s) => (s.stage === undefined ? [] : [s.stage])))].sort(
      (a, b) => a - b,
    ),
    splitAllocations: src.split ?? null,
    wholeBufferFallback: src.fallback ?? null,
    hf32: src.hf32,
    versionedBuffers: src.versioned ?? null,
    vectorScopes: f.steps.filter((s) => s.kind === "simd").length,
    edges: counts,
  };
}

const vary = ["gmUse", "cubeUse", "vectorUse", "issue", "sync", "local"] as const;
export function trialDuration(t: Estimate, op: number) {
  if (!Number.isInteger(op) || !t.tasks[op]) throw Error("Choose an operation from this block.");
  const { end } = schedule(t.tasks, t.r, t.mixed, { op, scale: 0.8 });
  return { blockNs: end, deltaNs: end - t.plan.end };
}

export function sensitivity(entries: Analyzed[]) {
  const base = entries[0].t.r;
  if (entries.some((e) => !e.t.complete)) return null;
  const change = (times: number[]) =>
    times.length === 2 && times[0] > 0 ? (100 * (times[1] - times[0])) / times[0] : null;
  const times = entries.map((e) => e.t.full!);
  const samples = vary.flatMap((key) => {
    const [label, , min, max] = settings[key];
    return [0.8, 1.2].map((multiplier) => {
      const raw = base[key] * multiplier;
      const value = Math.max(min, Math.min(max, raw));
      const rates: Rates = { ...base, [key]: value };
      const ns = entries.map(({ model }) => estimate(model, rates).full!);
      return { key, label, multiplier, value, clipped: value !== raw, ns, changePct: change(ns) };
    });
  });
  const changes = samples.flatMap((s) => (s.changePct === null ? [] : [s.changePct]));
  const lo = Math.min(...changes),
    hi = Math.max(...changes);
  return {
    baselineNs: times,
    baselinePct: change(times),
    rangePct: changes.length ? [lo, hi] : null,
    signFlip: changes.length > 0 && Math.min(lo, change(times)!) < 0 && Math.max(hi, change(times)!) > 0,
    samples,
  };
}

export function diagnosticBrief(entries: Analyzed[]) {
  return {
    basis:
      "Selected block. One time-tight chain per version in the fixed model schedule. Tied paths can differ. Durations do not predict savings. UB uses the first peak logical slot. Sensitivity varies one parameter at a time by ±20% within bounds using the full grid.",
    versions: entries.map(({ model: m, t, label }) => {
      const path = criticalPath(t, m),
        peak = peakDetails(m);
      return {
        label,
        coverage: coverage(m, t),
        path: {
          totalNs: path.ns,
          criticalOps: path.all.size,
          engineNs: Object.fromEntries(engines.map((name, i) => [name, path.pieces[i]])),
          steps: path.links.length,
          firstSteps: path.links.slice(0, 32).map(({ op, reasons, ties }) => ({
            op: op + 1,
            line: m.f.steps[op].line,
            stage: m.f.steps[op].stage,
            wave: m.f.steps[op].wave,
            reasons,
            ties,
          })),
        },
        ub: {
          allocated: peak.allocated,
          peak: peak.peak,
          firstSlot: peak.slot === null ? null : peak.slot + 1,
          tiedSlots: peak.slots.length,
          live: peak.buffers.map((b) => ({ name: b.name, bytes: b.bytes, lines: b.lines.slice(0, 8) })),
        },
      };
    }),
    sensitivity: sensitivity(entries),
  };
}
