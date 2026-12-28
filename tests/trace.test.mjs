import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decode, validate, pair } from "../viewer/trace.ts";
import { measure, differences, uniqueMatch, union, intersect } from "../viewer/analysis.ts";
import { expand } from "../collector/schedule.ts";

const sample = () => decode(readFileSync(new URL("../examples/input-slots.json", import.meta.url)));
const read = (text) => decode(Buffer.from(text));
const meta = JSON.parse(readFileSync(new URL("../examples/plan-meta.json", import.meta.url)));
const schedule = {
  num_stages: 2,
  num_tasks: 3,
  minimal_II: 20,
  latencies: [8, 15, 4],
  iis: [5, 10, 3],
  resource_flags: [2, 16, 4],
  data_dependencies: [
    [0, 1, 0, 8],
    [1, 2, 0, 15],
    [1, 0, 2, 15],
    [1, 0, -1, 15],
  ],
  register_phase_dependencies: [],
  resource_dependencies: [],
  owner_exclusions: [],
  manual_schedule: true,
  manual_stages: [0, 1, 2],
  start_times: [1, 20, 40],
  sorted_indices: [0, 1, 2],
  timestamp: 0,
};

test("T01 / T05: trace and metrics", () => {
  const { indexes } = validate(sample());
  assert.deepEqual(
    indexes.map((i) => i.byId.size),
    [9, 9],
  );
  const [a, b] = indexes.map(({ run }) => measure(run, run.events, run.clock.window));
  assert.deepEqual(a.metrics, {
    span: 114,
    ii: 36,
    active: 72,
    gap: 24,
    overlap: 0,
    ratio: 0,
    busy: 114,
    share: 60,
  });
  assert.deepEqual(b.metrics, {
    span: 90,
    ii: 24,
    active: 72,
    gap: 0,
    overlap: 24,
    ratio: (24 / 36) * 100,
    busy: 90,
    share: 60,
  });
  assert.deepEqual(a.holes, [
    [36, 48],
    [72, 84],
  ]);
  assert.deepEqual(b.blocks, [
    [24, 36],
    [48, 60],
  ]);
});
test("T02: UTF-8, unknown format and fields, repeated and escaped keys, exact integers", () => {
  for (const text of ['{"x":1,"x":2}', String.raw` {"a":[{"id":1,"\u0069d":1}]}`])
    assert.throws(() => read(text), /Duplicate key/);
  for (const text of ["{", "[1,]", "{}{}", "-.1", "1.0000000000000001"]) assert.throws(() => read(text), /F01/);
  assert.throws(() => decode(new Uint8Array([255])), /UTF-8/);
  const bad = sample();
  assert.throws(() => validate({ ...bad, format: "kernel-pipeline/0.2" }), /format/);
  assert.throws(() => validate({ ...bad, extra: true }), /extra/);
  bad.runs[0].events[0].end = 2 ** 53;
  assert.throws(() => validate(bad), /events\[0\].end/);
});
test("T03: absolute first issue already includes stage offset", () => {
  const {
    trace: {
      runs: [r],
    },
  } = validate(expand(schedule, meta));
  assert.equal(r.evidence, "model");
  assert.deepEqual(
    r.events.map((t) => t.begin),
    [1, 20, 40, 21, 40, 60, 41, 60, 80],
  );
  assert.equal(r.edges.length, 7);
  assert.ok(r.edges.some((e) => e.from === "i0.t1" && e.to === "i2.t0"));
  assert.ok(r.coverage.warnings.some((s) => s.includes("unresolved")));
  assert.throws(() => expand(schedule, { ...meta, allTasksActive: false }));
  assert.throws(() => expand({ ...schedule, extra: 0 }, meta));
  assert.throws(() => expand({ ...schedule, iis: [1, 16, 4] }, meta));
  assert.throws(() => expand({ ...schedule, start_times: [1, 2, 40] }, meta));
});
test("T04: reject missing IDs, isolate cycles and respect inferred links", () => {
  const t = sample(),
    r = t.runs[0];
  r.events.push(r.events[0]);
  assert.throws(() => validate(t), /F02/);
  r.events.pop();
  const extra = { from: "missing", to: "load-0", kind: "order", basis: "declared" };
  r.edges.push(extra);
  assert.throws(() => validate(t), /F02/);
  extra.from = "compute-0";
  const x = validate(t).indexes[0];
  assert.ok(x.issues.some((s) => s.includes("cycle")));
  assert.equal(x.incoming.size, 0);
  extra.basis = "inferred";
  assert.equal(validate(t).indexes[0].issues.length, 0);
  r.events[0].end = 15;
  assert.ok(validate(t).indexes[0].issues[0].includes("F04"));
  r.edges[0].kind = "order";
  assert.equal(validate(t).indexes[0].issues.length, 0);
});
test("T06 / T07: clips, adjacent half-open intervals, nested repeats", () => {
  assert.deepEqual(
    union([
      [3, 5],
      [4, 6],
      [1, 3],
      [1, 3],
      [2, 3],
    ]),
    [[1, 6]],
  );
  assert.deepEqual(intersect([[0, 1]], [[1, 2]]), []);
  const t = sample();
  const ms = t.runs.map((r) => measure(r, r.events, [24, 60]).metrics);
  assert.deepEqual(
    ms.map((m) => [m.active, m.overlap]),
    [
      [24, 0],
      [36, 24],
    ],
  );
  assert.equal(t.runs[0].events[1].begin, 12);
});
test("T08: workload mismatches prevent pairing, condition mismatches block deltas", () => {
  const t = sample(),
    [a, b] = t.runs;
  const first = { ...t, runs: [a] },
    second = { ...t, runs: [b] };
  assert.deepEqual(differences(a, b), []);
  assert.throws(() => pair(first, { ...second, workload: { ...t.workload, logicalInput: "other" } }), /Q03/);
  b.conditions.context = "different";
  b.clock.unit = "ns";
  b.evidence = "simulation";
  assert.deepEqual(differences(a, b), ["evidence", "conditions.context", "clock.unit"]);
  assert.throws(() => validate(t), /loopII/);
});
test("T09: incomplete coverage, missing lanes and empty windows", () => {
  const t = sample(),
    [a, b] = t.runs;
  a.coverage.state = "partial";
  assert.throws(() => validate(t), /warnings/);
  a.coverage.warnings.push("Lost trace packets");
  assert.deepEqual(differences(a, b), ["coverage"]);
  const m = measure(a, a.events, a.clock.window).metrics;
  assert.equal(m.gap, null);
  assert.equal(m.overlap, null);
  assert.equal(m.active, 72);
  assert.equal(
    measure(
      b,
      b.events.filter((e) => e.step !== "load"),
      b.clock.window,
    ).metrics.overlap,
    null,
  );
  assert.equal(measure(b, b.events, [91, 110]).metrics.active, 0);
  assert.equal(measure(b, b.events, [91, 110]).metrics.ratio, null);
});
test("T10 / T11: no guessed locations, ambiguous matches or invented iterations", () => {
  const t = sample(),
    r = t.runs[0],
    e = r.events[0];
  assert.equal(uniqueMatch(e, [e, e]), undefined);
  e.location = { module: "foo", level: "ir", line: 2, basis: "candidate" };
  delete e.iteration;
  assert.equal(uniqueMatch(e, [e]), undefined);
  r.evidence = "device";
  r.grain = "instruction";
  delete r.loopII;
  assert.throws(() => validate(t), /artifactSha256/);
  r.artifactSha256 = "a".repeat(64);
  r.sourceSha256 = "1".repeat(64);
  assert.equal(validate(t).indexes[0].byId.get(e.id).location.basis, "candidate");
  e.iteration = 3;
  assert.throws(() => validate(t), /F05/);
});
