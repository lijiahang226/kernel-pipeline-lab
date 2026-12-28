import test from "node:test";
import assert from "node:assert/strict";
import map from "../examples/split-tone.json" with { type: "json" };
import { analyze } from "../viewer/flow.ts";
import { reviewInput, schedule } from "../viewer/review.ts";
import { compareReview, readOperator } from "../viewer/review-compare.ts";

test("Review · preserve shared inputs and recover the original issue order", () => {
  const r = reviewInput(map);
  assert.deepEqual(
    r.base.issue,
    analyze(map).ops.map((o) => o.start),
  );
  assert.equal(r.steps.length, 27);
  assert.equal(r.checks.find((c) => c.title.includes("once across")).metric, "2,048 B");
  assert.equal(r.checks.find((c) => c.title.includes("multiple readers")).metric, "2 readers");
  assert.ok(!r.trials.some((t) => t.id === "gain"));
  assert.deepEqual(
    r.trials.map((t) => [t.id, t.end]),
    [
      ["scaled", 19],
      ["samples", 23],
      ["shifted", 23],
    ],
  );
  assert.equal(r.pairs.length, 0);
  assert.equal(r.evidence, "Static model only");
  assert.ok(r.checks.every((c) => c.note && !("action" in c)));
  const repeated = structuredClone(map);
  repeated.steps[1].region = repeated.steps[0].region;
  repeated.steps[1].bytes = repeated.steps[0].bytes;
  const issue = reviewInput(repeated).checks.find((c) => c.title.includes("Repeated MTE2"));
  assert.equal(issue.metric, "256 B");
  assert.deepEqual(
    issue.links.map((l) => l.op),
    [0, 1],
  );
});

test("Rotation · only move storage dependencies, even with multiple last readers", () => {
  const fixed = [[], [0], [0], [0], [1, 3]];
  const b = {
    id: "x",
    name: "x",
    slots: 1,
    space: "UB",
    bytes: 256,
    groups: [
      { write: 0, release: [0, 1, 2] },
      { write: 3, release: [3, 4] },
    ],
  };
  assert.deepEqual(schedule(fixed, [b]).issue, [0, 1, 1, 2, 3]);
  assert.deepEqual(schedule(fixed, [b], "x").issue, [0, 1, 1, 1, 2]);
  assert.deepEqual(schedule(fixed, [{ ...b, slots: 2 }], "x", -1).issue, [0, 1, 1, 2, 3]);
  assert.deepEqual(schedule(fixed, [b, { ...b, id: "y" }], "x").issue, [0, 1, 1, 2, 3]);
  assert.deepEqual(schedule([[], [0], [0], [0, 2], [1, 3]], [b], "x").issue, [0, 1, 1, 2, 3]);
  assert.throws(() => schedule(fixed, [b], "x", -1), /slot count/);
});

test("Review · compare with explicit scope checks and signed deltas", () => {
  const trial = structuredClone(map);
  const src = trial.buffers.find((b) => b.id === "samples");
  src.slots = 2;
  src.offset = 32768;
  const r = reviewInput(trial);
  const a = compareReview(trial, r, map);
  assert.equal(a.metrics.find((m) => m.name === "Declared UB").delta, 256);
  assert.equal(r.trials.find((t) => t.id === "samples" && t.delta === -1).end, reviewInput(map).base.slots);
  assert.ok(r.checks.some((c) => c.title.includes("fewer slot")));
  assert.throws(() => compareReview(map, reviewInput(map), { ...map, rows: 4 }), /Q03.*rows/);
  assert.throws(
    () => compareReview(map, reviewInput(map), { ...map, kernel: "other_kernel" }),
    /Q03.*kernel/,
  );
  assert.throws(() => compareReview(map, reviewInput(map), {}), /operator map/);
});

test("Activity review · merge overlaps, keep subcores and missing streams separate", () => {
  const activity = {
    format: "kernel-pipeline/pipe-0.1",
    unit: "ps",
    sourceSha256: map.sha256,
    infoSha256: map.sha256,
    kernel: map.kernel,
    durationPs: 500,
    records: [
      { core: "core0.veccore0", pipe: "MTE2", begin: 0, end: 90 },
      { core: "core0.veccore0", pipe: "MTE3", begin: 30, end: 110 },
      { core: "core0.veccore0", pipe: "VECTOR", begin: 50, end: 120 },
      { core: "core0.veccore1", pipe: "VECTOR", begin: 0, end: 100 },
    ],
  };
  const r = reviewInput({ ...map, activity });
  assert.deepEqual(r.pairs, [{ core: "core0.veccore0", transfer: 110, compute: 70, overlap: 60 }]);
  assert.match(r.evidence, /unknown/);
  activity.records.push({ core: "core0.veccore1", pipe: "MTE2", begin: 100, end: 125 });
  const mixed = reviewInput({ ...map, activity });
  const signal = mixed.checks.find((c) => c.title.includes("No recorded overlap"));
  assert.equal(signal.group, "Check");
  assert.match(signal.title, /1 of 2/);
  assert.deepEqual(
    signal.links.map((l) => l.core),
    ["core0.veccore1", "core0.veccore0"],
  );
  activity.records.pop();
  activity.records.splice(2, 1);
  const missing = reviewInput({ ...map, activity });
  assert.deepEqual(missing.pairs, []);
  assert.ok(missing.checks.some((c) => c.group === "Verify" && c.title.includes("Missing paired")));
});
test("Older offline reports · only import the declarative trace", () => {
  const html =
    '<script id="data" type="application/json">' +
    JSON.stringify({ trace: map, state: { view: "Pipeline" } }) +
    "</script><script>throw new Error()</script>";
  assert.deepEqual(structuredClone(readOperator(Buffer.from(html), "earlier.HTML")), map);
  assert.throws(() => readOperator(Buffer.from("<html>out</html>"), "x.html"), /offline operator/);
  assert.throws(
    () => readOperator(Buffer.from(html.replace("flow-0.1", "other-0.1")), "map.htm"),
    /offline operator/,
  );
});
