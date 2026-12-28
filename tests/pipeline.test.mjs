import test from "node:test";
import assert from "node:assert/strict";
import { pipelineProfile } from "../viewer/pipeline.ts";
import { agentBrief } from "../viewer/brief.ts";
import { parsePipe } from "../collector/pipe.ts";

const capture = (records, instr = false, durationPs = 100) => ({
  format: instr ? "kernel-pipeline/instr-0.1" : "kernel-pipeline/pipe-0.1",
  sourceSha256: "1".repeat(64),
  unit: "ps",
  kernel: "test",
  infoSha256: "2".repeat(64),
  durationPs,
  records,
});
const event = (pipe, begin, end, core = "core0.veccore0") => ({ pipe, begin, end, core });
const wait = (begin, end) => ({
  ...event("VECTOR", begin, end),
  opcode: "WAIT_FLAG",
  site: 1,
  line: 12,
});

test("Overlap uses transfer union, gaps exclude prologue, epilogue and touching intervals", () => {
  const f = capture([
    event("MTE2", 0, 20),
    event("MTE3", 10, 30),
    event("VECTOR", 10, 15),
    event("VECTOR", 15, 25),
    event("VECTOR", 45, 60),
    { ...event("SCALAR", 0, 95), marker: "MarkStamp1" },
  ]);
  const p = pipelineProfile(parsePipe(f));
  assert.equal(p.rows[0].transferPs, 30);
  assert.equal(p.rows[0].computePs, 30);
  assert.equal(p.leastOverlap.overlapPct, 50);
  assert.equal(p.leastOverlap.computeCoveredPct, 50);
  assert.equal(p.mostGaps.gapCount, 1);
  assert.equal(p.mostGaps.gapPct, 40);
  assert.equal(p.mostGaps.gapTransferPs, 5);
  assert.equal(p.mostGaps.blankPs, 15);
  assert.equal(p.mostGaps.blankCount, 1);
  assert.deepEqual(p.mostGaps.longestGapPs, [25, 45]);
  assert.equal(p.mostGaps.afterGap, "p4");
  assert.equal(p.highGaps, 1);
  assert.equal(p.mostWait, undefined);
  assert.equal(p.widest, undefined);
  const clip = pipelineProfile(f, [15, 30]);
  assert.equal(clip.rows[0].overlapPs, 10);
  assert.equal(clip.rows[0].computeCoveredPct, 100);
  assert.equal(clip.rows[0].gapCount, 0);
  assert.equal(clip.durationPs, 15);
});

test("No cross-core overlap or comparison across roles. Unknown compute stays out of peer statistics", () => {
  const p = pipelineProfile(
    capture([
      event("VECTOR", 10, 20),
      event("MTE2", 20, 50),
      event("VECTOR", 20, 60, "core1.veccore0"),
      event("MTE3", 10, 20, "core2.veccore0"),
      event("VECTOR", 0, 90, "core0.veccore1"),
      event("CUBE", 0, 100, "core0.cubecore"),
    ]),
  );
  assert.equal(p.paired, 1);
  assert.equal(p.lowOverlap, 1);
  assert.equal(p.leastOverlap.overlapPct, 0);
  assert.equal(p.widest.spreadPct, 75);
  assert.equal(p.widest.sampled, 3);
  assert.equal(p.widest.measured, 2);
  assert.equal(p.widest.minCore, "core0.veccore0");
  assert.equal(p.rows.find((r) => r.core === "core2.veccore0").gapPct, null);
  assert.equal(p.rows.find((r) => r.core === "core1.veccore0").overlapPct, null);
});

test("WAIT union is per subcore. Synchronization opcodes never count as compute or movement", () => {
  const f = capture(
    [
      wait(5, 25),
      wait(10, 40),
      { ...event("MTE2", 0, 100), opcode: "SET_FLAG", site: 2 },
      { ...event("VECTOR", 0, 10), opcode: "VF", site: 3 },
      { ...event("MTE2", 5, 15), opcode: "MOV_OUT_TO_UB", site: 4 },
    ],
    true,
  );
  const p = pipelineProfile({ ...f, loss: "reported" });
  assert.equal(p.coverage, "partial");
  assert.equal(p.mostWait.waitCount, 2);
  assert.equal(p.mostWait.waitPct, 35);
  assert.equal(p.longestWait.longestWait.event, "p1");
  assert.equal(p.highWait, 1);
  assert.equal(p.leastOverlap.overlapPct, 50);
  assert.equal(p.computing, 1);
  assert.equal(pipelineProfile(f, [20, 30]).mostWait.waitPct, 100);
  const noClock = pipelineProfile({ ...f, durationPs: undefined });
  assert.equal(noClock.mostWait.waitPct, null);
  assert.equal(noClock.mostWait.waitPs, 35);
  assert.equal(noClock.highWait, null);
});

test("Agent brief keeps the selected window, observed signal and coverage without claiming device idle", () => {
  const f = capture([event("VECTOR", 0, 10), event("MTE2", 10, 50), event("VECTOR", 50, 90)]);
  const brief = agentBrief(f, { cores: ["core0.veccore0"], windows: [[5, 55]] });
  const data = JSON.parse(brief.split("```json")[1].split("```")[0]);
  const r = data.runs[0];
  assert.equal(r.metrics.gap, null);
  assert.equal(r.pipeline.selected.gapPct, 80);
  assert.equal(r.pipeline.selected.blankPs, 0);
  assert.equal(r.pipeline.selected.gapTransferPs, 40);
  assert.equal(r.pipeline.selected.overlapPct, 0);
  assert.equal(r.pipeline.coverage, "unknown");
  assert.equal(r.pipeline.rows, undefined);
});

test("One stable launch exposes all four signals without cross-core or cross-capture timing", () => {
  const trace = capture(
    [
      { ...event("MTE2", 0, 50), opcode: "MOV_OUT_TO_UB", site: 1 },
      { ...event("VECTOR", 5, 10), opcode: "VF", site: 2 },
      { ...event("VECTOR", 70, 75), opcode: "VF", site: 2 },
      { ...event("VECTOR", 50, 90, "core1.veccore0"), opcode: "VF", site: 3 },
      { ...wait(40, 60), site: 4 },
    ],
    true,
  );
  const p = pipelineProfile(trace);
  assert.equal(p.lowOverlap, 1);
  assert.equal(p.highGaps, 1);
  assert.equal(p.highWait, 1);
  assert.equal(p.widest.spreadPct, 75);
  assert.equal(p.mostGaps.blankPs, 10);
  assert.equal(p.mostGaps.gapTransferPs, 40);
});
