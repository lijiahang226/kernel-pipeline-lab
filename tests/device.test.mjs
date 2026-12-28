import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readInput, parsePipe, projectPipe, sha256, toPs, ns } from "../collector/pipe.ts";
import { indexRun } from "../viewer/trace.ts";
import { measure } from "../viewer/analysis.ts";
import { sourceLines, generatedLines } from "../viewer/source.ts";

const importPipe = (bytes, info, artifactSha256) =>
  readInput(bytes, { requireRaw: true, info, artifactSha256 });
const encode = (val) => Buffer.from(JSON.stringify(val));
const event = (name, ts, dur, pid = "core2.cubecore") => ({ pid, tid: name, name, ts, dur, ph: "X" });
const sample = () => ({
  displayTimeUnit: "ns",
  profilingType: "op",
  schemaVersion: 1,
  traceEvents: [
    event("MTE2", 0.00000045, 0.00060606),
    event("CUBE", 0.00029, 0.0005),
    event("MTE2", 0.0001, 0.0003),
    event("VECTOR", 0, 0.003, "core2.veccore0"),
    event("VECTOR", 0.01, 0.003, "core2.veccore1"),
    { ...event("SCALAR", 0.007, 0.002), name: "MarkStamp91" },
  ],
});
const csv = Buffer.from("Op Name,Op Type,Task Duration(us),\r\nop_01,mix,0.016,\r\n");
test("Pipe v1 · decimal endpoint rounding, source identity, no lane merging or fake iterations", async () => {
  const src = encode(sample()),
    p = await importPipe(src, csv, "a".repeat(64));
  assert.equal(p.sourceSha256, await sha256(src));
  assert.equal(p.infoSha256, await sha256(csv));
  assert.equal(p.durationPs, 16000);
  assert.equal(p.records[0].begin, 0);
  assert.equal(p.records[0].end, 607);
  assert.equal(ns(607), "0.607");
  assert.equal(toPs("0.607"), 607);
  assert.equal(toPs("1.2"), 1200);
  assert(Number.isNaN(toPs("0.0009")));
  assert.deepEqual(parsePipe(JSON.parse(JSON.stringify(p))), p);
  const r = projectPipe(p).runs[0],
    idx = indexRun(r, 0);
  assert.equal(idx.cores.size, 3);
  assert.equal(r.events[4].record, "traceEvents[4]");
  assert.equal(r.events[5].pipe, "MARK");
  assert(!r.events.some((e) => e.iteration !== undefined || e.location !== undefined));
  assert.equal(r.edges.length, 0);
  const m = measure(r, idx.cores.get("core2.cubecore"), r.clock.window);
  assert.deepEqual(m.blocks, [[290, 607]]);
  assert.equal(m.metrics.busy, 790);
  assert.equal(m.metrics.active, 500);
  assert.equal(m.metrics.ratio, null);
  assert.equal(m.metrics.gap, null);
});
test("Pipe v1 · reject other schemas, other grains, malformed timings, copies and mismatched metadata", async () => {
  for (const data of [
    { schemaVersion: 2 },
    { displayTimeUnit: "us" },
    { profilingType: "task" },
    { traceEvents: [] },
    { junk: 12 },
  ])
    await assert.rejects(importPipe(encode({ ...sample(), ...data })));
  for (const patch of [
    { name: "Instruction" },
    { ph: "B" },
    { pid: 0 },
    { ts: -1 },
    { dur: 0 },
    { dur: 1e-9 },
    { dur: "1.1" },
    { ts: 1e12 },
    { args: {} },
  ]) {
    const obj = sample();
    Object.assign(obj.traceEvents[0], patch);
    await assert.rejects(importPipe(encode(obj)), /P01|F01/);
  }
  await assert.rejects(importPipe(encode(sample()), Buffer.from("Op Name,Task Duration(us)\nt,0.001")), /P02/);
  await assert.rejects(importPipe(encode(sample()), Buffer.concat([csv, csv])), /P01/);
  await assert.rejects(
    importPipe(Buffer.from(JSON.stringify(sample()).replace('"ts":', '"ts":0,"ts":'))),
    /Duplicate/,
  );
  const p = await importPipe(encode(sample()));
  assert(!p.kernel && !p.artifactSha256);
  assert.throws(() => parsePipe({ ...p, coverage: "complete" }), /F01/);
  assert.throws(() => parsePipe({ ...p, unit: "ns" }), /F01/);
});
test("Input dispatch · sidecars and raw mode require a native capture", async () => {
  const legacy = { format: "kernel-pipeline/0.1" };
  assert.deepEqual({ ...(await readInput(encode(legacy))) }, legacy);
  const buf = encode(sample());
  const capture = await readInput(buf);
  assert.deepEqual(capture, await importPipe(buf));
  await assert.rejects(importPipe(encode(capture)), /P01/);
  await assert.rejects(readInput(encode(legacy), { info: csv }), /P01/);
  await assert.rejects(readInput(encode(capture), { artifactSha256: "a".repeat(64) }), /P01/);
  for (const e of [event("VECTOR", 1, 1), event("CUBE", 1, 1, "core1.veccore0")]) {
    await assert.rejects(importPipe(encode({ ...sample(), traceEvents: [e] })), /P01/);
  }
});
test("Bound source · reject candidates, swapped builds, files, records and out-of-range lines", async () => {
  const run = JSON.parse(readFileSync(new URL("../examples/input-slots.json", import.meta.url))).runs[0];
  run.artifactSha256 = "a".repeat(64);
  run.sourceSha256 = "b".repeat(64);
  const e = run.events[0],
    text = Buffer.from("one\r\ntwo\r\nthree\r\n");
  e.location = { module: "test", level: "ir", basis: "direct", line: 2 };
  const desc = {
    format: "kernel-pipeline/source-0.1",
    build: run.build,
    artifactSha256: run.artifactSha256,
    sourceSha256: run.sourceSha256,
    module: "test",
    level: "ir",
    fileSha256: await sha256(text),
  };
  const lines = await sourceLines(run, e, encode(desc), text);
  assert.deepEqual(
    lines.filter((l) => l.active),
    [{ line: 2, text: "two", active: true }],
  );
  for (const patch of [
    { build: "other" },
    { module: "other" },
    { level: "generated" },
    { sourceSha256: "c".repeat(64) },
    { artifactSha256: "d".repeat(64) },
  ])
    await assert.rejects(sourceLines(run, e, encode({ ...desc, ...patch }), text), /Q02/);
  await assert.rejects(sourceLines(run, e, encode(desc), Buffer.from("changed")), /SHA-256/);
  e.location.line = 4;
  await assert.rejects(sourceLines(run, e, encode(desc), text), /outside/);
  e.location.basis = "candidate";
  await assert.rejects(sourceLines(run, e, encode(desc), text), /Direct location/);
});

const instruction = (name, ts, address = "0x5a7") => ({
  ...event("CUBE", ts, 0.003),
  name,
  args: { pc_addr: address, code: "/sdk/impl.h:3\n/tmp/local/tl_kernel.asc:2" },
});
const tagged = () => ({
  ...sample(),
  traceEvents: [
    instruction("WAIT_FLAG", 0, "0x56"),
    instruction("MMAD", 0.004),
    instruction("MMAD", 0.01),
    { ...instruction("MMAD", 0.02), pid: "core4.cubecore" },
  ],
});
const meta = Buffer.from("Op Name,Task Duration(us),Device Id,Pid\nprobe,0.035,1,92\n");
const report = "Op Name: probe\nTask Duration(us): 0.035\nDevice Id: 1\nPid: 92\n";

test("InstrTimeline · distinguish waits, repeat sites only on the same subcore, keep addresses and source text private", async () => {
  const src = Buffer.from("first\nsecret_expression\nthird\n");
  const input = encode(tagged());
  const file = await readInput(input, { generated: src, artifactSha256: "a".repeat(64) });
  assert.equal(file.format, "kernel-pipeline/instr-0.1");
  assert.deepEqual(
    file.records.map((x) => x.site),
    [1, 2, 2, 3],
  );
  assert.doesNotMatch(JSON.stringify(file), /0x5a7|impl.h|local|secret_expression/);
  const run = projectPipe(parsePipe(JSON.parse(JSON.stringify(file)))).runs[0];
  assert.equal(run.grain, "instruction");
  assert.equal(run.events[0].step, "other");
  assert.equal(run.events[1].step, "compute");
  assert.equal(run.events[1].location.line, 2);
  assert.equal(run.coverage.state, "unknown");
  assert.equal(measure(run, run.events.slice(0, 3), run.clock.window).metrics.active, 6000);
  assert.equal((await generatedLines(file.generatedSha256, 2, src))[1].text, "secret_expression");
  await assert.rejects(generatedLines(file.generatedSha256, 2, Buffer.from("wrong")), /mismatch/);
  await assert.rejects(readInput(input, { generated: src }), /artifact/);
  await assert.rejects(
    readInput(input, { generated: Buffer.from("one"), artifactSha256: "a".repeat(64) }),
    /out-of-range/,
  );
});

test("Device log · distinguish loss from unknown, match basic info and handle application replay", async () => {
  for (const data of [sample(), tagged()]) {
    const read = (log, info = meta) => readInput(encode(data), { info, log: Buffer.from(log) });
    const partial = await read(report + "[WARN] channel has data loss\n");
    assert.equal(projectPipe(partial).runs[0].coverage.state, "partial");
    assert.equal(projectPipe(await read(report)).runs[0].coverage.state, "unknown");
    const replay = await read(report.replace("92", ""), Buffer.from(meta.toString().replace("92", "NA")));
    assert.ok(replay.logSha256);
    for (const key of ["probe", "0.035", "92", "Device Id: 1"])
      await assert.rejects(read(report.replace(key, "x")), /disagree/);
    await assert.rejects(read(report + report), /disagree/);
    await assert.rejects(readInput(encode(data), { log: Buffer.from(report) }), /matching/);
    assert.throws(() => parsePipe({ ...partial, logSha256: undefined }), /F01|P01/);
  }
});

test("Auxiliary warp entries · retain source ordinal after filtering activity and metadata", async () => {
  const x = {
    pid: "warp.core2.veccore0",
    tid: "Warp 0",
    name: "Warp_0",
    ph: "X",
    ts: 0,
    dur: 0.002,
    args: { block_id: 0, core_id: 2, core_type: 0, warp_id: 0 },
  };
  const m = { pid: x.pid, tid: x.tid, name: "thread_sort_index", ph: "M", args: { sort_index: 0 } };
  for (const data of [tagged(), sample()]) {
    const arr = data.traceEvents;
    data.traceEvents = [x, arr[0], m, ...arr.slice(1)];
    const file = await readInput(encode(data));
    assert.equal(file.extras, 2);
    assert.equal(projectPipe(file).runs[0].events[1].record, "traceEvents[3]");
    file.records[1].ordinal = 1;
    assert.throws(() => parsePipe(file), /ordinal/);
    data.traceEvents[0] = { ...x, name: "unknown" };
    await assert.rejects(readInput(encode(data)), /P01/);
  }
});

test("InstrTimeline · reject mixed grains and unsupported arguments, never guess an ambiguous line", async () => {
  const data = tagged();
  const obj = data.traceEvents[0];
  obj.args.code += "\n/tmp/other/tl_kernel.asc:17";
  assert.equal((await readInput(encode(data))).records[0].line, undefined);
  for (const args of [{ ...obj.args, pc_addr: "path" }, { ...obj.args, more: 1 }, { code: "" }, {}]) {
    data.traceEvents[0] = { ...obj, args };
    await assert.rejects(readInput(encode(data)), /P01/);
  }
  data.traceEvents[0] = sample().traceEvents[0];
  await assert.rejects(readInput(encode(data)), /P01/);
});
