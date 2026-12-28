import test from "node:test";
import assert from "node:assert/strict";
import { ratesFor, estimate, estimateBrief, schedule, roughTime } from "../viewer/estimate.ts";
import { review } from "../viewer/review.ts";
import { analyzeGrid } from "../collector/source.ts";
import { chips, publishedChips, chipLabel } from "../collector/source-settings.ts";
import schema from "../spec/tir.schema.json" with { type: "json" };
import { inspectPython } from "../collector/python.ts";
import { analyzeTir } from "../viewer/tir.ts";
import { agentBrief } from "../viewer/brief.ts";
import { criticalPath, coverage, peakDetails, sensitivity, trialDuration } from "../viewer/diagnostics.ts";

const r = ratesFor("Ascend 950DT", {
  cores: 1,
  cube: 1,
  vector: 1,
  hbm: 1000,
  local: 1000,
  issue: 0,
  sync: 0,
  gmUse: 100,
  cubeUse: 100,
  vectorUse: 100,
});
test("Time · half-open overlaps, compute gaps and exposed dependency delays", () => {
  const p = schedule(
    [
      [0, 0, 10000, 0],
      [2, 3, 6000, 0],
      [1, 1, 7000, 0, 0],
      [2, 3, 3000, 0, 1, 2],
    ],
    r,
    true,
  );
  assert.deepEqual(p.spans, [
    [0, 10],
    [0, 6],
    [10, 17],
    [17, 20],
  ]);
  assert.equal(p.overall.overlapPct, 60);
  assert.equal(p.overall.gapPct, 55);
  assert.equal(p.transferInGaps, 4);
  assert.equal(p.wait, 11);
  assert.equal(p.waiting[2], 0);
  assert.equal(p.blockers[3], 2);
  assert.equal(p.longest, 3);
  assert.equal(p.roles[1].gapPct, null);
});
test("Time · GM bandwidth is shared, dual Vector costs use the slower active lane", () => {
  const p = schedule(
    [
      [0, 0, 4000, 0],
      [4, 0, 4000, 0],
      [5, 4, 500, 1000],
    ],
    r,
    true,
  );
  assert.deepEqual(p.spans, [
    [0, 4],
    [4, 8],
    [0, 4],
  ]);
  assert.equal(p.queue[1], 4);
  assert.equal(p.wait, 0);
  assert.equal(p.roles[1].active, 2);
  assert.equal(p.roles[2].active, 4);
  assert.equal(p.end, 8);
  assert.equal(schedule([[0, 0, 4000, 0]], { ...r, hbm: 500 }, true).end, 8);
  assert.equal(schedule([[2, 3, 4000, 0]], { ...r, cube: 2 }, true).end, 2);
  assert.equal(schedule([[6, 2, 4000, 0]], { ...r, sync: 50 }, true).end, 54);
  assert.equal(ratesFor("Ascend 950DT", { hbm: 0, cube: NaN }).cube, 432);
});
const source = `@T.prim_func
def wave(X: T.Tensor((3, 2, 64), "float32"), Y: T.Tensor((3, 2, 64), "float32")):
    with T.Kernel(3) as core:
        inp = T.alloc_shared((2, 64), "float32")
        out = T.alloc_shared((2, 64), "float32")
        if core < 2:
            T.copy(X[core,:,:], inp)
            T.ascend_set_flag("MTE2_V", 0)
            T.ascend_wait_flag("MTE2_V", 0)
            with T.SimdVF():
                for j in T.Serial(core + 1):
                    T.simd.vsts(out[j,0], T.simd.vld(inp[j,0]))
            T.copy(out, Y[core,:,:])
`;
const run = async (raw = source) => {
  const parsed = inspectPython(raw);
  return analyzeGrid(parsed, parsed.kernels[0], "wave.py", { chip: "Ascend 950DT", inputs: {}, block: 0 });
};
test("Published 950 configurations agree with the source report schema, replay and rates", async () => {
  const tiers = [
    ["Ascend 950DT", 32, 432, 27, 4000],
    ["Ascend 950DT (36C)", 36, 486, 30, 4000],
    ["Ascend 950DT (28C)", 28, 378, 23, 4000],
    ["Ascend 950PR", 32, 432, 27, 1600],
    ["Ascend 950PR (28C)", 28, 378, 23, 1400],
  ];
  assert.deepEqual(chips, schema.properties.source.properties.chip.enum);
  assert.deepEqual(
    publishedChips,
    tiers.map(([name]) => name),
  );
  assert.equal(chips[0], "Ascend 950DT");
  assert.equal(ratesFor("Ascend 910B").cores, 24);
  assert.deepEqual(ratesFor("Ascend 910B"), ratesFor("Ascend 910C"));
  const file = inspectPython(source);
  const durations = [];
  for (const [chip, cores, cube, vector, hbm] of tiers) {
    const report = await analyzeGrid(file, file.kernels[0], "wave.py", { chip, inputs: {}, block: 0 });
    const m = analyzeTir(JSON.parse(JSON.stringify(report)));
    const t = estimate(m);
    assert.equal(m.f.source.chip, chip);
    assert.equal(t.width, 2 * cores);
    assert(chipLabel(chip).endsWith(cores + "C / " + 2 * cores + "V"));
    assert.deepEqual([t.r.cores, t.r.cube, t.r.vector, t.r.hbm], [cores, cube, vector, hbm]);
    assert.equal(ratesFor(chip, { hbm: 700 }).hbm, 700);
    assert.equal(ratesFor(chip).hbm, hbm);
    assert.equal(estimateBrief(m).gridNs, t.full);
    assert.ok(agentBrief(report, {}).includes(chip));
    durations.push(t.full);
  }
  assert(durations[3] > durations[0]);
  assert(durations[4] > durations[2]);
  assert.throws(() => ratesFor("Ascend 950PR (36C)"), /Unknown/);
});
test("Critical path · gap filling, tied predecessors, reservation order and rescheduling", () => {
  const tasks = [
    [2, 3, 6000, 0],
    [0, 0, 4000, 0, 0],
    [4, 0, 6000, 0],
    [4, 0, 3000, 0, 2],
  ];
  const plan = schedule(tasks, r, true);
  assert.deepEqual(plan.spans, [
    [0, 6],
    [6, 10],
    [0, 6],
    [10, 13],
  ]);
  const path = criticalPath({ tasks, plan });
  assert.equal(path.ns, 13);
  assert.deepEqual(path.chain, [0, 1, 3]);
  assert.deepEqual(path.all, new Set([0, 1, 2, 3]));
  assert.deepEqual(path.incoming[1].get(2), ["GM queue"]);
  assert.deepEqual(path.links.at(-1).reasons, ["GM queue"]);
  assert.equal(path.links[1].ties, 2);
  const t = { tasks, plan, r, mixed: true };
  assert.equal(trialDuration(t, 2).deltaNs, 0);
  assert.ok(Math.abs(trialDuration(t, 1).deltaNs + 0.8) < 1e-8);
  const parallel = tasks.slice(0, 1).concat([tasks[2]]);
  const ties = criticalPath({ tasks: parallel, plan: schedule(parallel, r, true) });
  assert.deepEqual(ties.ends, [0, 1]);
  assert.equal(ties.ns, 6);
  assert.equal(plan.end, 13);
});
test("Grid · equal work with idle or unlaunched groups, legacy peaks and partial coverage", async () => {
  for (const n of [2, 3]) {
    const f = await run(source.replace("Kernel(3)", "Kernel(" + n + ")").replace("core + 1", "1"));
    const m = analyzeTir(f),
      t = estimate(m, { cores: 2 });
    assert.deepEqual([t.width, t.activeCount, t.activePct, t.activeSpread], [4, 2, 50, 0]);
    assert.equal(t.spread, n === 2 ? 0 : 100);
    assert.deepEqual(t.slowest, [0, 1]);
    assert.equal(t.gridPeak, 1024);
    assert.deepEqual(t.peakBlocks, [0, 1]);
    const c = coverage(m, t);
    assert.equal(c.idleBlocks, n - 2);
    assert.equal(c.edges.Flag, 1);
    const peak = peakDetails(m);
    assert.equal(
      peak.buffers.reduce((sum, b) => sum + b.bytes, 0),
      peak.peak,
    );
    assert.equal(peak.curve[peak.slot], 1024);
    assert.deepEqual(peak.buffers.map((b) => b.name).sort(), ["inp", "out"]);
    assert.ok(criticalPath(t, m).links.some((l) => l.reasons.includes("Flag") && l.reasons.includes("Data")));
    delete f.source.grid[0].peakUB;
    assert.equal(estimate(analyzeTir(f)).gridPeak, null);
    f.source.grid = [];
    const model = analyzeTir(f),
      partial = estimate(model);
    assert.deepEqual(
      [partial.activeCount, partial.activeSpread, partial.gridPeak, partial.full],
      [null, null, null, null],
    );
    assert.equal(sensitivity([{ model, t: partial, label: "Current" }]), null);
  }
});
test("Model · sensitivity varies one setting at a time and respects the bounds", async () => {
  const m = analyzeTir(await run()),
    t = estimate(m, r);
  const e = { model: m, t, label: "Before" };
  const probe = sensitivity([e, { ...e, label: "After" }]);
  assert.equal(probe.samples.length, 12);
  assert.equal(probe.samples.filter((s) => s.clipped).length, 3);
  assert.deepEqual(probe.rangePct, [0, 0]);
  assert.equal(probe.signFlip, false);
  for (const s of probe.samples) assert.equal(s.ns[0], estimate(m, { ...r, [s.key]: s.value }).full);
  assert.equal(t.full, estimate(m, r).full);
});
test("Time · source review needs no device data and follows chip assumptions", async () => {
  const f = await run(),
    m = analyzeTir(f);
  for (const settings of [undefined, { hbm: 400 }]) {
    const v = review(m, settings),
      plan = estimate(m, settings).plan;
    const item = v.checks.find((c) => c.title === "Source timing estimate");
    assert.equal(item.metric, roughTime(plan.end));
    assert.equal(item.links[0].view, "Estimate");
    assert.ok(!v.checks.some((c) => c.metric === "No activity"));
    assert.match(estimateBrief(m, settings).basis, /No device measurements/);
  }
  assert.equal(roughTime(5561), "5.6 µs");
  assert.equal(roughTime(42.123), "42 ns");
  assert.equal(roughTime(null), "—");
});
test("Time · unequal and inactive logical blocks, reload, launch coverage, brief", async () => {
  const f = await run(),
    m = analyzeTir(JSON.parse(JSON.stringify(f)));
  assert.deepEqual(f.steps[1].vectorWork, [128]);
  assert.deepEqual(f.steps[1].flags, [0]);
  const a = estimate(m);
  assert.equal(a.covered, 3);
  assert.equal(a.spread, 100);
  assert.equal(a.rows[2].end, 0);
  assert.ok(a.rows[1].end > a.rows[0].end);
  assert.equal(a.groups[1].spread, 100);
  assert.equal(a.full, a.rows[1].end);
  assert.equal(estimateBrief(m).gridNs, a.full);
  assert.ok(agentBrief(f, { timing: r }).includes('"dependencyWaitNs"'));
  assert.ok(!agentBrief(f, {}).includes('"tasks": ['));
  f.source.grid.pop();
  assert.equal(estimate(analyzeTir(f)).spread, null);
  f.source.grid[0].blocks = [0];
  assert.throws(() => analyzeTir(f));
  await assert.rejects(run(source.replace('T.ascend_set_flag("MTE2_V", 0)', "pass")), /Missing producer/);
});
test("Time · explicit slot and address table identities, conditional unroll", async () => {
  const s = `def create(cfg):
    K = cfg.tiles
    @T.prim_func
    def update(table: T.Tensor((1,), "int64")):
        with T.Kernel(1) as core:
            tile = T.alloc_shared((2, K, 64), "float32")
            data = T.make_tensor_from_addr(table[0], (4, K, 64), "float32")
            for wave in T.Serial(2):
                T.copy(data[wave,:,:], tile[wave,:,:])
                with T.SimdVF():
                    for i in T.unroll(K, explicit=True):
                        if i < wave + 1:
                            T.simd.vsts(tile[wave,i,0], T.simd.vld(tile[wave,i,0]))
                T.copy(tile[wave,:,:], data[wave+2,:,:])
`;
  const p = inspectPython(s);
  assert.deepEqual(
    p.kernels[0].fields.map((f) => f.name),
    ["cfg.tiles"],
  );
  const f = await analyzeGrid(p, p.kernels[0], "table.py", {
    chip: "Ascend 950DT",
    block: 0,
    inputs: { "cfg.tiles": 2 },
  });
  assert.deepEqual(f.steps[4].vectorWork, [256]);
  assert.equal(analyzeTir(f).local.length, 2);
  assert.notEqual(f.steps[0].writes[0], f.steps[3].writes[0]);
  assert.equal(analyzeTir(f).write, 1024);
  assert.equal(estimate(analyzeTir(f)).spread, null);
});
