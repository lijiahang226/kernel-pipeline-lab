import test from "node:test";
import assert from "node:assert/strict";
import {
  collectCounters,
  markerOptions,
  validateCounters,
  summarizeCounters,
} from "../collector/counters.ts";
import {
  roofline,
  operatorWork,
  timelineShares,
  example,
  launchWork,
  presetLimits,
  defaultLimits,
} from "../viewer/performance.ts";

test("Roofline presets use the precision and resource scope of the supplied work", () => {
  const chip = "Ascend 950PR (28C)";
  const w = {
    launch: false,
    scope: "Block",
    chip,
    traffic: 800,
    gemms: 1,
    mixed: true,
    dtype: "bfloat16",
    cubeGroup: true,
    vectorCores: 2,
  };
  assert.deepEqual(presetLimits(launchWork, chip), {
    cubeGflops: 378000,
    vectorGflops: 23000,
    bandwidthGBs: 1400,
  });
  const limits = defaultLimits(w);
  assert.deepEqual(limits, { cubeGflops: 13500, vectorGflops: 821, bandwidthGBs: 50 });
  assert.equal(roofline(w, limits).preset, chip);
  assert.equal(roofline(w, { ...limits, bandwidthGBs: 51 }).preset, undefined);
  assert.equal(presetLimits({ ...w, vectorCores: 1 }, chip).vectorGflops, 411);
  assert.equal(presetLimits({ ...w, dtype: "float32" }, chip), undefined);
  assert.deepEqual(defaultLimits({ ...w, chip: "Ascend 910C" }), example);
  const single = { ...w, mixed: false, cubeGroup: false, vectorCores: 1 };
  assert.equal(defaultLimits(single).bandwidthGBs, 25);
  assert.equal(presetLimits(single, "Ascend 950DT (36C)").bandwidthGBs, 56);
});

const enc = (s) => new TextEncoder().encode(s);
const json = (x) => enc(JSON.stringify(x));
const metadata = (level = "Level1", metrics = "ACL_AICORE_PIPE_UTILIZATION") =>
  json({ config: { experimental_config: { _profiler_level: level, _aic_metrics: metrics } } });
const header =
  "Name,Duration(us),aic_mac_ratio,aiv_vec_ratio,aic_fixpipe_ratio,cube_utilization(%),Device_id,Stream ID,Task ID,Start Time(us),Input Shapes";
const data = enc(
  [
    header,
    '"k,1",1.25,0.20,0.0,0.80,98.125,0,1,2,1700000000000001.001,"32,16"',
    '"k,1",2.75,0.40,0.60,N/A,97.375,0,1,3,1700000000000001.002,"32,16"',
    '"k,1",0.5,,0.99,-,,0,1,4,1700000000000001.003,"32,32"',
  ].join("\r\n"),
);

test("count a GEMM with an accumulator once and keep the scope of each work estimate", () => {
  const f = {
    format: "kernel-pipeline/tir-0.1",
    block: 0,
    blocks: 32,
    steps: [
      { kind: "gemm", dims: [32, 16, 8], reads: ["a", "b", "c"] },
      { kind: "simd", reads: ["c"] },
    ],
    buffers: [
      { id: "a", dtype: "float16" },
      { id: "b", dtype: "float16" },
      { id: "c", dtype: "float32" },
    ],
  };
  const w = operatorWork(f, 512);
  const m = roofline(w, example, 100);
  assert.equal(m.cubeFlops, 8192);
  assert.equal(m.plot.intensity, 16);
  assert.equal(m.plot.achieved, undefined);
  assert.equal(m.minimumNs, 6.4);
  assert.equal(m.plot.ridge, 50);
  assert.deepEqual(m.plot.limiting, ["GM"]);
  assert.equal(m.plot.ceiling, 1.28);
  assert.match(m.excluded, /Vector/);
  assert.equal(m.plot.crossover.resource, "Cube");
  assert.ok(Math.abs(m.plot.crossover.reduction - 0.68) < 1e-10);
  f.buffers[1].dtype = "float32";
  assert.equal(roofline(operatorWork(f, 512), example).plot, null);
  assert.equal(roofline(operatorWork({}, 512), example).plot, null);
  assert.throws(() => roofline(w, { ...example, cubeFlops: 1 }));
});
test("mixed resource ceiling uses max time and shows above-roof diagnostics", () => {
  const model = { ...example, gmBytes: 40, cubeFlops: 4000, vectorFlops: 800 };
  const { minimumNs, plot } = roofline(launchWork, model, 4000);
  assert.equal(minimumNs, 2);
  assert.deepEqual(plot.limiting, ["Vector"]);
  assert.equal(plot.peak, 2.4);
  assert.equal(plot.achieved, 1.2);
  assert.equal(plot.above, false);
  assert.equal(roofline(launchWork, model, 1500).plot.above, true);
  const tie = roofline(launchWork, { ...model, gmBytes: 160 });
  assert.deepEqual(tie.plot.limiting, ["GM", "Vector"]);
  assert.equal(tie.plot.crossover, undefined);
  assert.equal(roofline(launchWork, { ...example, vectorFlops: 800 }, 4000).plot, null);
  for (const n of [0, -1, Infinity, 1.1, "4", Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => roofline(launchWork, { ...model, vectorFlops: n }));
  }
  assert.throws(() => roofline(launchWork, { ...model, bad: 1 }));
  assert.throws(() => roofline(launchWork, { ...model, bandwidthGBs: 0 }));
});
test("per-core pipe shares use unions over task duration and leave missing engines unknown", () => {
  const f = {
    format: "kernel-pipeline/pipe-0.1",
    durationPs: 100,
    records: [
      { core: "core0.cubecore", pipe: "CUBE", begin: 10, end: 35 },
      { core: "core0.cubecore", pipe: "CUBE", begin: 30, end: 45 },
      { core: "core0.cubecore", pipe: "SCALAR", begin: 0, end: 90, marker: "wait" },
      { core: "core0.veccore0", pipe: "MTE2", begin: 30, end: 40 },
      { core: "core0.veccore1", pipe: "VECTOR", begin: 20, end: 40 },
    ],
  };
  const rows = timelineShares(f);
  assert.deepEqual(
    rows.map((r) => r.fraction),
    [0.35, undefined, 0.2],
  );
  assert.equal(rows[0].pipes.length, 1);
  assert.deepEqual(timelineShares({ ...f, durationPs: undefined }), []);
  assert.deepEqual(timelineShares({ ...f, format: "kernel-pipeline/instr-0.1" }), []);
});
test("Slow calls use strict local thresholds and keep full-sample coverage", async () => {
  const lines = [100, 100, 100, 100, 100, 100, 105, 106].map((t, i) =>
    ["tile", t, i === 7 ? "0.5" : "0.99", i === 7 ? "" : "0.8"].join(","),
  );
  const input = await collectCounters(
    enc(["Name,Duration(us),aic_mac_ratio,aiv_vec_ratio", ...lines].join("\n")),
    metadata(),
  );
  const selected = input.select("tile");
  const summary = summarizeCounters(selected);
  assert.equal(summary.durationPs, 100e6);
  assert.equal(summary.p95Ps, 105650000);
  assert.equal(summary.maxRow, 8);
  assert.equal(summary.tail.thresholdPs, 105e6);
  assert.deepEqual(summary.tail.slowRows, [8]);
  assert.deepEqual(summary.measures[0].split, { slow: 0.5, other: 0.99 });
  assert.equal(summary.measures[1].split, undefined);
  const small = summarizeCounters(input.select("tile", [1, 2, 3, 4, 5, 6, 8]));
  assert.equal(small.tail.thresholdPs, undefined);
  assert.deepEqual(small.tail.slowRows, []);
  for (const c of selected.calls) c.durationPs = c.row * 100;
  const wide = summarizeCounters(selected);
  assert.equal(wide.tail.thresholdPs, 1150);
  assert.deepEqual(wide.tail.slowRows, []);
  for (const c of selected.calls) c.durationPs = 100;
  assert.deepEqual(summarizeCounters(selected).tail.slowRows, []);
  for (const c of selected.calls) c.ppm.aic_mte2_ratio = c.ppm.aic_mac_ratio;
  assert.deepEqual(
    summarizeCounters(selected).leaders.map((m) => m.key),
    ["aic_mac_ratio", "aic_mte2_ratio"],
  );
});

test("quoted CSV, percent and ratio columns, partial metrics and ambiguous launch groups", async () => {
  const c = await collectCounters(data, metadata());
  assert.equal(c.groups.length, 2);
  assert.throws(() => c.select("k,1"));
  assert.throws(() => c.select("k,1", [1, 3]));
  assert.throws(() => c.select("k,1", [2, 1]));
  const f = c.select("k,1", [1, 2]);
  const s = summarizeCounters(f);
  assert.equal(s.durationPs, 2000000);
  assert.equal(s.measures.find((m) => m.key === "cube_utilization(%)").median, 0.9775);
  assert.equal(s.measures.find((m) => m.key === "aiv_vec_ratio").median, 0.3);
  assert.equal(s.measures.find((m) => m.key === "aic_fixpipe_ratio").count, 1);
  assert.deepEqual(
    s.leaders.map((m) => m.key),
    ["aic_mac_ratio", "aiv_vec_ratio"],
  );
  assert.equal(summarizeCounters(c.select("k,1", [3])).measures.length, 1);
  assert.equal(validateCounters(JSON.parse(JSON.stringify(f))).calls[1].row, 2);
  assert.throws(() => validateCounters({ ...f, calls: [f.calls[0], f.calls[0]] }));
  assert.throws(() => validateCounters({ ...f, skipped: 1 }));
});
test("invalid evidence cannot supply measured ratios", async () => {
  await assert.rejects(collectCounters(data, metadata("Level0")));
  await assert.rejects(collectCounters(data, metadata("Level1", "ACL_AICORE_NONE")));
  await assert.rejects(collectCounters(enc("Name,Duration(us),aic_mac_ratio\nx,1,-"), metadata()));
  await assert.rejects(collectCounters(enc('Name,Duration(us),aic_mac_ratio\n"x,1,0.2'), metadata()));
  for (const value of ["101", "1.01", "-0.5", "NaN"]) {
    const c = await collectCounters(enc("Name,Duration(us),aic_mac_ratio\nx,1," + value), metadata());
    assert.throws(() => c.select("x"));
  }
});
test("CPU marker connects a launch to a precise task even with asynchronous execution and ns rounding", async () => {
  const c = await collectCounters(data, metadata());
  const marker = {
    name: "selected",
    cat: "cpu_op",
    ph: "X",
    ts: "1700000000000000.05",
    dur: 0.01,
    pid: 11,
    tid: 9,
  };
  const launch = { ...marker, name: "LaunchKernel", ts: "1700000000000000.051", args: { connection_id: 12 } };
  const device = {
    ...marker,
    name: "k,1",
    ts: "1700000000000001.002",
    dur: 2.75075,
    pid: 2,
    tid: 7,
    args: { connection_id: 12, "Physic Stream Id": 1, "Task Id": 3 },
  };
  assert.deepEqual(
    [...markerOptions(json([marker, marker, { ...device, cat: "hardware" }]))],
    [["selected", 2]],
  );
  const match = (d, extra = []) => c.marked("k,1", json([marker, launch, d, ...extra]), "selected", 0);
  await assert.rejects(c.marked("k,1", json([marker, { ...launch, pid: 27 }, device]), "selected", 0));
  const selected = await c.marked(
    "k,1",
    json([
      marker,
      { ...launch, pid: 27 },
      device,
      { ph: "M", name: "process_name", args: { name: "CANN" }, pid: 27 },
    ]),
    "selected",
    0,
  );
  assert.equal(selected.calls[0].row, 2);
  assert.equal(selected.calls[0].durationPs, 2750000);
  assert.equal(selected.traceSha256.length, 64);
  await assert.rejects(match({ ...device, dur: 2.751 }));
  await assert.rejects(match({ ...device, ts: "1700000000000001.001" }));
  await assert.rejects(match({ ...device, args: { ...device.args, connection_id: 13 } }));
  await assert.rejects(match(device, [device]));
  await assert.rejects(match(device, [marker]));
  await assert.rejects(c.marked("k,1", json([marker, launch, device]), "selected", 1));
});
