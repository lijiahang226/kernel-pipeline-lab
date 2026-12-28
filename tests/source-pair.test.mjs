import test from "node:test";
import assert from "node:assert/strict";
import { inspectPython } from "../collector/python.ts";
import { analyzePair, bindFields } from "../collector/source-pair.ts";
import { analyzeTir } from "../viewer/tir.ts";
import { compareSource } from "../viewer/source-compare.ts";
import { compareReview } from "../viewer/review-compare.ts";
import { review } from "../viewer/review.ts";
import { ratesFor } from "../viewer/estimate.ts";
import { agentBrief } from "../viewer/brief.ts";
import { analyzeBatch, boundarySheet, parseSheet, rowInputs, maxShapes } from "../collector/shapes.ts";
import { saveBatch, restoreBatch, summarizeBatch } from "../viewer/shape-batch.ts";

const initial = `@T.prim_func
def copy_rows(X: T.Tensor((N, 8), "float32"), Y: T.Tensor((N, 8), "float32")):
    with T.Kernel(2) as core:
        temp = T.alloc_shared((N, 8), "float32")
        T.copy(X, temp)
        T.copy(X, temp)
        T.copy(temp, Y)
`;
const optimized = initial
  .replace("        T.copy(X, temp)\n", "")
  .replaceAll("(N,", "(n,")
  .replaceAll('"float32"', "dtype");
const side = (raw) => ({ name: "move.py", file: inspectPython(raw) });
const launch = { chip: "Ascend 950DT", block: 0, inputs: { N: 4, dtype: "float32" } };
const compare = (before, after) => compareReview(after, review(analyzeTir(after)), before);
const metric = (diff, name) => diff.metrics.find((m) => m.name === name);

test("Shape batch · spreadsheet rows, per-row controls and explicit overrides", () => {
  const fields = [
    "tokens",
    "sequences",
    "state_pages",
    "heads",
    "_HEAD_DIM",
    "state_stride",
    "cores",
    "CuTokens",
    "Slots",
    "HasState",
  ].map((name, i) => ({ name, kind: i < 7 ? "number" : "array" }));
  const defaults = {
    tokens: "32",
    sequences: "1",
    state_pages: "3",
    heads: "8",
    _HEAD_DIM: "16",
    state_stride: "2048",
    cores: "32",
    CuTokens: "[0,32]",
    Slots: "[2]",
    HasState: "[1]",
  };
  const sheet = parseSheet(
    "TOKENS,sequences,heads,Slots,HasState\n17,1,,,0\n157,2,16,[2,0],[0,1]\n73,1,,,",
    fields,
  );
  const row = (i) => rowInputs(fields, defaults, new Set(["Slots"]), sheet, i, "Ascend 910B", true);
  assert.deepEqual(row(0).CuTokens, [0, 17]);
  assert.deepEqual(row(0).HasState, [0]);
  assert.deepEqual(row(1).Slots, [2, 0]);
  assert.deepEqual(row(1).HasState, [0, 1]);
  assert.deepEqual(row(1).CuTokens, [0, 78, 157]);
  assert.equal(row(1).state_stride, 4096);
  assert.deepEqual(row(2).Slots, [2]);
  assert.equal(row(2).cores, 24);
  assert.deepEqual(row(2).CuTokens, [0, 73]);
  assert.equal(defaults.tokens, "32");
  assert.deepEqual(parseSheet("tokens\tCuTokens\r\n73\t[0,73]", fields).rows, [["73", "[0,73]"]]);
  for (const bad of [
    "tokens,TOKENS\n1,2",
    "missing\n1",
    "heads,sequences\n1",
    "tokens\n" + "2\n".repeat(maxShapes + 1),
  ])
    assert.throws(() => parseSheet(bad, fields));
});

const batchRun = (ns, alive = () => true, progress = () => {}, swap = false) =>
  analyzeBatch(
    side(initial),
    side(optimized),
    { columns: ["N"], rows: ns.map((n) => [String(n)]) },
    (i) => ({ ...launch, inputs: { ...launch.inputs, N: ns[i] } }),
    swap,
    alive,
    progress,
  );

test("Shape batch · isolate invalid rows, compare each shape under shared rates, reverse both versions", async () => {
  const progress = [];
  const batch = await batchRun(
    [0, 4, 9],
    () => true,
    (i) => progress.push(i),
  );
  assert.deepEqual(progress, [1, 2, 3]);
  assert.equal(batch.index, 1);
  const rows = summarizeBatch(batch).rows;
  assert.match(rows[0].error, /Before/);
  assert.equal(metric(rows[1], "GM reads").delta, -128);
  assert.equal(metric(rows[2], "GM reads").delta, -288);
  const timing = ratesFor(launch.chip, { hbm: 777, issue: 101 });
  const changed = summarizeBatch(batch, timing);
  for (const i of [1, 2]) {
    const single = await analyzePair(side(initial), side(optimized), { ...launch, inputs: rows[i].inputs });
    const diff = compareSource(analyzeTir(single.before), analyzeTir(single.after), timing);
    assert.deepEqual(changed.rows[i].metrics, diff.metrics);
    assert.notEqual(metric(rows[i], "Block time").delta, metric(changed.rows[i], "Block time").delta);
  }
  const reverse = summarizeBatch(await batchRun([4, 9], undefined, undefined, true));
  assert.equal(metric(reverse.rows[1], "GM reads").delta, 288);
  await assert.rejects(batchRun([0, -1]), /No valid shapes/);
  let active = true;
  await assert.rejects(
    batchRun(
      [4, 9],
      () => active,
      (n) => {
        active = n === 1;
      },
    ),
    /cancelled/,
  );
});

test("Shape batch · offline selection, agent brief and cross-source rejection", async () => {
  const batch = await batchRun([4, 0, 9]);
  batch.index = 2;
  const { before, after } = batch.rows[2];
  const saved = JSON.parse(JSON.stringify(saveBatch(batch)));
  assert.equal(saved.rows[2], null);
  const restored = restoreBatch(saved, after, before);
  assert.deepEqual(summarizeBatch(restored), summarizeBatch(batch));
  const brief = agentBrief(after, {}, before, saved);
  const data = JSON.parse(brief.split("\x60\x60\x60json\n")[1].split("\n\x60\x60\x60")[0]);
  assert.equal(data.shapeBatch.selected, 3);
  assert.equal(data.shapeBatch.metrics[0], "Grid time");
  assert.equal(data.diagnostics.versions.length, 2);
  assert.equal(data.diagnostics.sensitivity.samples.length, 12);
  assert.equal(data.diagnostics.versions[0].coverage.covered, 2);
  assert.ok(data.diagnostics.versions[1].path.steps > 0);
  assert.equal(data.shapeBatch.rows.length, 3);
  assert.ok(data.shapeBatch.rows[1].error);
  assert.equal(data.shapeBatch.rows[2].label, "N=9");
  assert.doesNotMatch(brief, /@T.prim_func/);
  assert.throws(() => restoreBatch({ ...saved, index: 0 }, after, before), /Invalid/);
  assert.throws(() => restoreBatch({ ...saved, columns: ["BAD"] }, after, before), /Invalid/);
  saved.rows[0].after.sha256 = "0".repeat(64);
  assert.throws(() => restoreBatch(saved, after, before), /Invalid/);
});

test("Source pair · bind once, preserve side-only parameters and reject ambiguous types", () => {
  const [a, b] = [initial, optimized].map((raw) => side(raw).file.kernels[0]);
  const fields = bindFields(a.fields, b.fields);
  assert.deepEqual(
    fields.map((f) => [f.left, f.right]),
    [
      ["N", "n"],
      [undefined, "dtype"],
    ],
  );
  const num = (name) => ({ name, kind: "number" });
  assert.deepEqual(
    bindFields([num("n"), num("N")], [num("N")]).map((f) => f.right),
    [undefined, "N"],
  );
  assert.throws(() => bindFields([num("x")], [{ name: "x", kind: "array" }]), /input types/);
});

test("Source pair · same basename, matched scope, swap, common rates and agent brief", async () => {
  const { before, after } = await analyzePair(side(initial), side(optimized), launch);
  assert.notEqual(before.sha256, after.sha256);
  assert.equal(before.inputs, after.inputs);
  assert.equal(before.source.signature, after.source.signature);
  assert.equal(compare(before, after).metrics[0].delta, -128);
  const a = analyzeTir(before),
    b = analyzeTir(after);
  const diff = compareSource(a, b);
  assert.equal(metric(diff, "GM reads").changePct, -50);
  assert.equal(metric(diff, "GM overlap").delta, null);
  assert.equal(metric(diff, "Dependency wait").changePct, null);
  assert.equal(metric(diff, "Repeated GM reads").delta, -1);
  assert.ok(metric(diff, "Block time").delta < 0);
  assert.equal(diff.before.covered, 2);
  const swapped = await analyzePair(side(initial), side(optimized), launch, true);
  assert.deepEqual(swapped, { after: before, before: after });
  assert.equal(metric(compareSource(b, a), "Block time").delta, -metric(diff, "Block time").delta);
  const timing = ratesFor(launch.chip, { issue: 300 });
  const adjusted = compareSource(a, b, timing);
  assert.equal(adjusted.before.r.issue, 300);
  assert.equal(adjusted.after.r.issue, 300);
  assert.notEqual(metric(diff, "Block time").delta, metric(adjusted, "Block time").delta);
  const text = agentBrief(after, { timing }, before);
  const data = JSON.parse(text.split("\x60\x60\x60json\n")[1].split("\n\x60\x60\x60")[0]);
  assert.deepEqual(data.comparison.estimates, adjusted.metrics);
  assert.ok(!text.includes("@T.prim_func"));
});

test("Source pair · block mismatching tensor layout, dtype, grid, chip and kernel", async () => {
  for (const candidate of [
    optimized.replaceAll("(n, 8)", "(8, n)"),
    optimized.replace("T.Tensor((n, 8), dtype)", "T.StridedTensor((n, 8), (16, 1), dtype)"),
    optimized.replaceAll("dtype", '"int32"'),
  ]) {
    await assert.rejects(analyzePair(side(initial), side(candidate), launch), /tensor interface/);
  }
  const { before, after } = await analyzePair(side(initial), side(optimized), launch);
  assert.throws(() => compare(before, { ...after, blocks: 3 }), /blocks/);
  assert.throws(
    () => compare(before, { ...after, source: { ...after.source, signature: "0".repeat(64) } }),
    /tensor interface/,
  );
  assert.throws(
    () => compare(before, { ...after, source: { ...after.source, chip: "Ascend 910B" } }),
    /chip/,
  );
  assert.throws(
    () => compare(before, { ...after, source: { ...after.source, parameters: "{}" } }),
    /parameters/,
  );
  await assert.rejects(
    analyzePair(side(initial), side(optimized.replace("copy_rows", "other")), launch),
    /same kernel/,
  );
  await assert.rejects(
    analyzePair(side(initial), side(optimized), launch, false, () => false),
    /cancelled/,
  );
});

test("Source pair · no invented grid estimates or changes for identical sources", async () => {
  const { before, after } = await analyzePair(side(initial), side(initial), launch);
  const diff = compareSource(analyzeTir(before), analyzeTir(after));
  assert.ok(diff.metrics.every((m) => m.delta === 0 || m.delta === null));
  after.source.grid = [];
  const partial = compareSource(analyzeTir(before), analyzeTir(after));
  assert.equal(metric(partial, "Grid time").delta, null);
  assert.equal(metric(partial, "Core time spread").after, null);
  assert.equal(metric(partial, "Block time").delta, 0);
});
test("Shape sweep · preserve state and explicit prefix, deduplicate and validate points", () => {
  const sheet = {
    columns: ["HasState", "tokens", "CuTokens"],
    rows: [
      ["[0]", "17", "[0,17]"],
      ["[1,0]", "73", "[0,20,73]"],
    ],
  };
  const result = boundarySheet(sheet, "tokens", 64, 2, 1);
  assert.deepEqual(result.columns, ["tokens", "HasState", "CuTokens"]);
  assert.deepEqual(
    result.rows.map((row) => Number(row[0])),
    [63, 64, 65, 127, 128, 129],
  );
  assert.deepEqual(result.rows[2], ["65", "[1,0]", "[0,20,65]"]);
  assert.equal(sheet.rows[1][2], "[0,20,73]");
  const other = { columns: ["tokens"], rows: [[""]] };
  assert.deepEqual(boundarySheet(other, "tokens", 1, 2, 0, "[0,7]").rows, [
    ["1", "[0,1]"],
    ["2", "[0,2]"],
    ["3", "[0,3]"],
  ]);
  assert.throws(() => boundarySheet(sheet, "tokens", 4, 1, 1), /prefix/);
  for (const v of [0, 22, 1.5]) assert.throws(() => boundarySheet(sheet, "tokens", 64, v), /multiples/);
});
test("Shape observations · compare only adjacent values with identical controls", async () => {
  const batch = await batchRun([8, 7, 9]);
  for (const [i, row] of batch.rows.entries()) {
    row.after.source.parameters = JSON.stringify({
      tokens: [8, 7, 9][i],
      CuTokens: [0, [8, 7, 9][i]],
      HasState: [Number(i === 2)],
    });
    row.before.source.parameters = row.after.source.parameters;
    if (!i) row.after.source.grid[0].tasks[0][2] *= 100;
  }
  batch.columns = ["tokens", "CuTokens", "HasState"];
  const summary = summarizeBatch(batch);
  assert.equal(summary.axis, "tokens");
  const jumps = summary.rows.map((row) => row.flags.some((s) => s.includes("≥20%")));
  assert.deepEqual(jumps, [true, false, false]);
  assert.equal(metric(summary.rows[0], "Grid time").scope, "grid");
  assert.equal(metric(summary.rows[0], "Block time").scope, "block");
});
