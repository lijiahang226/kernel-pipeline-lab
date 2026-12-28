import test from "node:test";
import assert from "node:assert/strict";
import { inspectPython } from "../collector/python.ts";
import { crossBundle, helperNames } from "../collector/cross-input.ts";
import { simulateCross } from "../collector/cross-source.ts";
import { scheduleCross } from "../collector/cross-schedule.ts";
import { ratesFor } from "../viewer/estimate.ts";

const chip = "Ascend 950PR";
const rates = { ...ratesFor(chip), cores: 1, cube: 1, cubeUse: 100, local: 1, issue: 0, sync: 2 };
const work = (core, pipe, n) => ({
  core,
  pipe,
  kind: pipe === "CUBE" ? "cube" : "move",
  work: n,
  label: pipe,
  path: "",
  line: 4,
});
const signal = (core, pipe, kind, flag = "2/6") => ({ ...work(core, pipe, 0), kind, cross: true, flag });
const c = "Cube",
  a = "Vector 0",
  b = "Vector 1";

test("Merged transfer, compute and wait intervals count concurrent workers once", () => {
  const plan = scheduleCross(
    [
      work(c, "CUBE", 4000),
      signal(c, "CUBE", "wait"),
      work(c, "CUBE", 4000),
      work(a, "MTE3", 8),
      signal(a, "MTE3", "set"),
      work(b, "MTE3", 10),
      signal(b, "MTE3", "set"),
    ],
    rates,
  );
  assert.deepEqual(plan.steps[1].signals, [4, 6]);
  assert.equal(plan.steps[1].ready, 4);
  assert.equal(plan.steps[1].start, 12);
  assert.equal(plan.elapsed, 16);
  assert.equal(plan.movement, 10);
  assert.equal(plan.overlapPct, 40);
  assert.equal(plan.bubblePct, 50);
  assert.equal(plan.crossBubble, 8);
  assert.equal(plan.crossWait, 8);
  assert.equal(plan.wait, 8);
  assert.equal(plan.workers[1].overlapPct, null);
  assert.deepEqual(plan.gaps, [[4, 12]]);
});

test("Reused flags broadcast per round, ready consumers do not pay an extra handoff", () => {
  const plan = scheduleCross(
    [
      work(c, "FIXP", 4),
      signal(c, "FIXP", "set"),
      work(c, "FIXP", 8),
      signal(c, "FIXP", "set"),
      signal(a, "S", "wait"),
      signal(a, "S", "wait"),
      work(a, "MTE2", 2),
      work(b, "MTE2", 9),
      signal(b, "MTE2", "wait"),
      signal(b, "MTE2", "wait"),
    ],
    rates,
  );
  assert.deepEqual(
    plan.links.map((l) => l.round),
    [1, 1, 2, 2],
  );
  assert.equal(plan.steps[6].start, 14);
  assert.equal(plan.steps[8].stall, 0);
  assert.equal(plan.steps[9].stall, 5);
  assert.equal(plan.crossWait, 14);
  assert.equal(plan.bubblePct, null);
});

test("Missing peers, count mismatches and circular orders stop simulation", () => {
  const send = signal(a, "S", "set"),
    receive = signal(c, "S", "wait");
  assert.throws(() => scheduleCross([receive], rates), /Unmatched wait/);
  assert.throws(() => scheduleCross([send], rates), /Unmatched set/);
  assert.throws(() => scheduleCross([send, receive, receive], rates), /Unequal/);
  assert.throws(
    () => scheduleCross([receive, signal(c, "S", "set"), signal(a, "S", "wait"), send], rates),
    /Cyclic/,
  );
  assert.throws(() => scheduleCross([send, { ...receive, flag: "4/6" }], rates), /Unmatched/);
  assert.throws(() => scheduleCross([send, { ...receive, core: b }], rates), /Unmatched/);
});

const source = `from .relay import send
@T.prim_func
def miniature(A:T.Tensor((2,8,8),"float16"), Enabled:T.Tensor((2,), "int32")):
    with T.Kernel(2) as tile:
        left=T.alloc_l1((8,8),"float16")
        right=T.alloc_l1((8,8),"float16")
        total=T.alloc_l0c((8,8),"float32")
        temp=T.alloc_shared((8,8),"float16")
        with T.Cube():
            T.copy(A[tile,:,:],left)
            for i in T.serial(2):
                if not True or Enabled[tile] > 0:
                    T.ascend_cross_core_wait_flag(2,"PIPE_MTE1",6)
                T.gemm(left,right,total)
                T.ascend_cross_core_set_flag(2,"PIPE_M",8)
        with T.Vector(2) as peer:
            for j in T.serial(2):
                with T.SimtVF(threads=64):
                    for i in T.Parallel(8):
                        temp[peer,i]=i+1
                T.ascend_set_flag("V_MTE3",j)
                T.ascend_wait_flag("V_MTE3",j)
                T.copy(temp,right)
                if Enabled[tile]:
                    send(6)
                T.ascend_cross_core_wait_flag(2,"PIPE_V",8)`;
const relay = {
  name: "relay.py",
  raw: `@T.macro
def send(index):
    T.ascend_cross_core_set_flag(2,"PIPE_MTE3",index)`,
};
const file = inspectPython(source);
test("Selected block, short-circuit not, imported macros, staged GEMM and source lines", () => {
  assert.deepEqual(helperNames(file, true), ["relay.py"]);
  const bundle = crossBundle(file, 0, [relay]);
  const m = simulateCross(bundle, { Enabled: [0, 1] }, chip, 1);
  assert.equal(m.workers.length, 3);
  assert.equal(m.links.filter((l) => l.cross).length, 8);
  assert.equal(m.links.filter((l) => !l.cross).length, 4);
  assert.equal(m.steps.find((s) => s.path === relay.name).line, 3);
  const gemm = m.steps.find((s) => s.kind === "cube");
  assert.match(source.split("\n")[gemm.line - 1], /T.gemm/);
  assert.equal(gemm.work, 1024);
  assert.equal(m.steps[gemm.after[0]].work, 256);
  for (const s of m.steps) {
    for (const id of s.deps) assert.ok(m.steps[id].end <= s.start);
    for (const id of s.signals) assert.ok(m.steps[id].end + (s.cross ? m.rates.sync : 0) <= s.start);
  }
  assert.equal(simulateCross(bundle, { Enabled: [0, 1] }, chip).links.filter((l) => l.cross).length, 4);
  assert.throws(() => simulateCross(bundle, { Enabled: [0, 1] }, chip, 2), /Choose a block/);
  assert.throws(() => simulateCross(bundle, {}, chip), /Provide Enabled/);
  assert.throws(() => simulateCross(crossBundle(file, 0), { Enabled: [1, 1] }, chip), /imported/);
  assert.throws(() => crossBundle(file, 0, [relay, relay]), /distinct/);
  const bad = crossBundle(file, 0, [{ ...relay, raw: relay.raw.replace(",index)", ",missing)") }]);
  assert.throws(() => simulateCross(bad, { Enabled: [1] }, chip), /relay.py L3/);
});
test("Scenario values for computed control words are explicit and bounds checked", () => {
  const local = source.replace(
    "with T.Cube():",
    'Enabled=T.alloc_shared((2,),"int32")\n        with T.Cube():',
  );
  const bundle = crossBundle(inspectPython(local), 0, [relay]);
  const inputs = { Enabled: { sequence: 0, patch: { 1: 5 } } };
  assert.deepEqual(simulateCross(bundle, inputs, chip, 1).scenarios, ["Enabled"]);
  assert.throws(() => simulateCross(bundle, { Enabled: [0] }, chip, 1), /Enabled\[1\]/);
  assert.throws(() => simulateCross(bundle, { Enabled: { sequence: 0.5 } }, chip), /sequence start/);
});
test("A scalar mailbox requires a matching handoff after publication", () => {
  const mailbox = `@T.prim_func
def relay_cell(C:T.Tensor((1,),"int32"),D:T.Tensor((4,),"float16")):
    with T.Kernel(1):
        tile=T.alloc_l1((4,),"float16")
        with T.Cube():
            T.ascend_cross_core_wait_flag(4,"PIPE_S",1)
            for j in T.serial(C[0]):
                T.copy(D,tile)
        with T.Vector(2) as lane:
            if lane==0:
                C[0]=3
                T.ascend_cross_core_set_flag(4,"PIPE_S",1)`;
  const sim = (s) => simulateCross(crossBundle(inspectPython(s), 0), {}, chip);
  const m = sim(mailbox);
  assert.equal(m.steps.filter((s) => s.kind === "gm").length, 3);
  assert.equal(m.steps.find((s) => s.kind === "gm").start, m.rates.issue + m.rates.sync);
  assert.throws(() => sim(mailbox.replace("PIPE_S", "PIPE_MTE1")), /scalar wait/);
  assert.throws(
    () => sim(mailbox.replace("C[0]=3\n                ", "").concat("\n                C[0]=3")),
    /no matching publication/,
  );
});
