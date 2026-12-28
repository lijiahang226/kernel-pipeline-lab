import test from "node:test";
import assert from "node:assert/strict";
import map from "../examples/split-tone.json" with { type: "json" };
import { analyze, activityOf, deviceEvents, waitSites } from "../viewer/flow.ts";
import { readInput } from "../collector/pipe.ts";

const copy = () => structuredClone(map);
test("Split tone · shared coefficients, two consumers and distinct output tiles", () => {
  const a = analyze(map);
  assert.equal(a.ops.length, 27);
  assert.equal(a.input, 1792);
  assert.equal(a.output, 2560);
  assert.equal(a.saved * map.tasks, 16384);
  assert.equal(a.ubEnd, 1280);
  assert.equal(a.repeated.length, 0);
  assert.equal(a.lives.filter((l) => l.buffer.id === "scaled").length, 5);
  assert.deepEqual(
    a.links.filter((e) => e.key === "samples").map((e) => e.b.title),
    ["Scale row", "Shift row"],
  );
  assert.deepEqual(
    a.links.filter((e) => e.a.pipe === "VECTOR").map((e) => e.b.title),
    ["Store Shifted", "Store Scaled"],
  );
  const variant = copy();
  variant.steps[1].region = variant.steps[0].region;
  variant.steps[1].bytes = variant.steps[0].bytes;
  assert.equal(analyze(variant).repeated.length, 1);
});
test("A value lives through every reader, including later readers on a different pipe", () => {
  const a = analyze(map);
  for (const l of a.lives) {
    assert.equal(l.free, Math.max(l.producer.end, ...l.readers.map((o) => o.end)));
    if (l.next) assert(l.next.start >= l.free);
    for (const user of l.readers) assert(l.producer.end <= user.start);
  }
  const first = a.lives.find((l) => l.buffer.id === "gain");
  assert.equal(first.readers.length, 5);
  assert.equal(first.next, undefined);
  const dst = a.lives.find((l) => l.buffer.id === "samples");
  assert.equal(dst.readers.length, 2);
  assert.equal(dst.next.row, 1);
  const result = a.lives.find((l) => l.buffer.id === "scaled");
  assert.equal(result.free, result.readers[0].end);
  assert(a.peak <= a.ubEnd);
});
test("Flow rejects alias overlap, dangling ownership, invalid layout, mismatched captures and unknown fields", () => {
  for (const edit of [
    (f) => (f.buffers[1].offset = 1),
    (f) => (f.steps[0].reads = ["none"]),
    (f) => (f.steps[2].x = 7),
    (f) => (f.steps[3].id = f.steps[0].id),
    (f) => (f.steps[3].line = f.steps[0].line),
    (f) => f.steps[6].writes.push("samples"),
    (f) => (f.guards[0].from = "missing"),
    (f) => (f.guards[1].from = "out7"),
    (f) => (f.guards.at(-1).to = "in3"),
    (f) => (f.guards[2].from = "out6"),
    (f) => (f.steps[2].region = f.steps[0].region),
    (f) => {
      delete f.steps[2].region;
      delete f.steps[2].bytes;
    },
    (f) => (f.steps.at(-1).once = 1),
    (f) => (f.rows = 0),
    (f) => (f.extra = "bad"),
    (f) => (f.capture = {}),
  ]) {
    const f = copy();
    edit(f);
    assert.throws(() => analyze(f), /F01|F06/);
  }
});
test("Device activity · actual overlap is union-based, waits excluded and unmapped instructions retained", async () => {
  const events = [
    ["VECTOR", "VF", 0, 6],
    ["MTE2", "MOV_OUT_TO_UB", 1, 3],
    ["MTE3", "MOV_UB_TO_OUT", 2, 3],
    ["VECTOR", "WAIT_FLAG_V", 5, 2],
    ["MTE2", "MOV_OUT_TO_UB", 6, 1],
  ];
  const bytes = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      displayTimeUnit: "ns",
      profilingType: "op",
      traceEvents: events.map(([tid, name, ts, dur], i) => ({
        tid,
        name,
        pid: "core0.veccore0",
        ph: "X",
        ts,
        dur,
        args: { code: i ? "" : "/build/tl_kernel.asc:1", pc_addr: "0x" + (i + 1) },
      })),
    }),
  );
  const file = await readInput(bytes, {
    info: Buffer.from("Op Name,Task Duration(us)\nsplit_tone_kernel,8"),
    generated: Buffer.from("example"),
    artifactSha256: "a".repeat(64),
  });
  const eventsForCore = deviceEvents(file).get("core0.veccore0");
  const s = activityOf(eventsForCore);
  assert.equal(s.overlap, 4000000);
  assert.equal(s.transfer, 5000000);
  assert.equal(s.compute, 6000000);
  assert.equal(s.waits.length, 1);
  assert.equal(s.waits[0].location, undefined);
  const f = copy();
  f.capture = file;
  assert.throws(() => analyze(f), /SHA-256/);
  f.generated = file.generatedSha256;
  analyze(f);
  f.kernel = "different";
  assert.throws(() => analyze(f), /kernel/);
});

test("Wait sites keep a single original record per line at its own subcore and ignore unmapped events", () => {
  const a = {
    id: "p1",
    core: "core0.veccore0",
    opcode: "WAIT_FLAG",
    begin: 8,
    end: 12,
    location: { line: 171 },
  };
  const b = { ...a, id: "p2", core: "core2.veccore0", begin: 0, end: 10 };
  const c = { ...a, id: "p3", location: { line: 155 } };
  const sites = waitSites(
    new Map([
      [a.core, [a, c, { ...a, location: undefined }, { ...a, opcode: "SET_FLAG", end: 500 }]],
      [b.core, [b]],
    ]),
  );
  assert.deepEqual(sites, [
    { line: 171, count: 2, longest: b },
    { line: 155, count: 1, longest: c },
  ]);
});
