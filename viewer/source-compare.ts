import { estimate, type Rates } from "./estimate.ts";
import type { analyzeTir } from "./tir.ts";

type Model = ReturnType<typeof analyzeTir>;
type Unit = "ns" | "%" | "B" | "count" | "slots";
type Value = number | null;
export type Metric = {
  section: string;
  scope: "grid" | "block" | "launched";
  name: string;
  unit: Unit;
  before: Value;
  after: Value;
  delta: Value;
  changePct: Value;
};

export function compareSource(a: Model, b: Model, rates?: Rates) {
  const before = estimate(a, rates),
    after = estimate(b, before.r);
  const x = before.plan,
    y = after.plan;
  const metrics: Metric[] = [];
  let scope: Metric["scope"] = "grid";
  let section = "Timing";
  const add = (name: string, unit: Unit, before: Value, after: Value) => {
    let delta = before === null || after === null ? null : after - before;
    if (delta !== null && Math.abs(delta) < 1e-8) delta = 0;
    const changePct = unit === "%" || !before || delta === null ? null : (100 * delta) / before;
    metrics.push({ scope, section, name, unit, before, after, delta, changePct });
  };
  add("Grid time", "ns", before.full, after.full);
  scope = "block";
  add("Block time", "ns", x.end, y.end);
  add("GM overlap", "%", x.overall.overlapPct, y.overall.overlapPct);
  add("Compute gaps", "%", x.overall.gapPct, y.overall.gapPct);
  add("Dependency wait", "ns", x.wait, y.wait);

  add("Compute active", "ns", x.overall.active, y.overall.active);
  add("GM active", "ns", x.overall.transfer, y.overall.transfer);
  add("GM during compute", "ns", x.overall.overlap, y.overall.overlap);
  add("Internal gaps", "count", x.overall.gaps.length, y.overall.gaps.length);
  add("Gap time", "ns", x.overall.gap, y.overall.gap);
  add("GM in gaps", "ns", x.transferInGaps, y.transferInGaps);
  add("Longest dependency delay", "ns", x.waiting[x.longest], y.waiting[y.longest]);
  section = "Core load";
  scope = "grid";
  add("Covered blocks", "count", before.covered, after.covered);
  add("Total blocks", "count", a.f.blocks, b.f.blocks);
  add("Grid coverage", "%", (100 * before.covered) / a.f.blocks, (100 * after.covered) / b.f.blocks);
  add("Group capacity", "count", before.width, after.width);
  add("Active groups", "count", before.activeCount, after.activeCount);
  add("Active group share", "%", before.activePct, after.activePct);
  add("Active group spread", "%", before.activeSpread, after.activeSpread);
  add("Active GM spread", "%", before.activeTrafficSpread, after.activeTrafficSpread);
  add("Grid max live UB", "B", before.gridPeak, after.gridPeak);
  section = "Legacy · launched groups";
  scope = "launched";
  add("Core time spread", "%", before.spread, after.spread);
  add("GM traffic spread", "%", before.trafficSpread, after.trafficSpread);
  for (const [i, g] of before.groups.entries()) {
    if (g.spread !== null || after.groups[i].spread !== null)
      add(g.role + " compute spread", "%", g.spread, after.groups[i].spread);
  }
  scope = "block";
  section = "Compute by role";
  for (const [i, l] of x.roles.entries()) {
    const r = y.roles[i];
    if (!l.active && !r.active) continue;
    add(l.role + " busy", "ns", l.active, r.active);
    add(l.role + " transfer overlap", "%", l.overlapPct, r.overlapPct);
    add(l.role + " compute gaps", "%", l.gapPct, r.gapPct);
  }
  section = "Data movement";
  add("GM reads", "B", a.read, b.read);
  add("GM writes", "B", a.write, b.write);
  add("Repeated GM reads", "count", a.repeated.size, b.repeated.size);
  add("Overlapping Vector reads", "B", a.overlap, b.overlap);
  const sum = (m: Model, bridge: boolean) =>
    m.f.steps.reduce(
      (n, s) => n + (s.kind === "copy" && !s.region && !!s.bridge === bridge ? s.bytes! : 0),
      0,
    );
  add("Local copies", "B", sum(a, false), sum(b, false));
  add("Cube / Vector handoffs", "B", sum(a, true), sum(b, true));
  section = "Operations";
  add("Operations", "count", a.f.steps.length, b.f.steps.length);
  for (const kind of ["copy", "gemm", "simd"])
    add(
      kind.toUpperCase(),
      "count",
      a.f.steps.filter((s) => s.kind === kind).length,
      b.f.steps.filter((s) => s.kind === kind).length,
    );
  add("Longest chain", "slots", a.slots, b.slots);
  section = "Storage";
  for (const space of new Set([...a.peaks, ...b.peaks].map((p) => p.space))) {
    const l = a.peaks.find((p) => p.space === space),
      r = b.peaks.find((p) => p.space === space);
    add("Peak live " + space, "B", l?.peak ?? 0, r?.peak ?? 0);
    add("Declared " + space, "B", l?.allocated ?? 0, r?.allocated ?? 0);
  }
  return { before, after, metrics };
}
