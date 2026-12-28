import test from "node:test";
import assert from "node:assert/strict";
import { crossGrid, crossPath, crossTrials, compareScope, blockWork } from "../collector/cross-analysis.ts";
import { scheduleCross } from "../collector/cross-schedule.ts";
import { simulateCross } from "../collector/cross-source.ts";
import { crossBundle } from "../collector/cross-input.ts";
import { inspectPython } from "../collector/python.ts";
import { criticalPath } from "../viewer/diagnostics.ts";
import { ratesFor, resource } from "../viewer/estimate.ts";

const chip = "Ascend 950DT";
const rates = {
  ...ratesFor(chip),
  cores: 1,
  hbm: 1,
  gmUse: 100,
  cube: 1,
  cubeUse: 100,
  local: 1,
  sync: 3,
  issue: 0,
};
const event = (core, pipe, kind, work, extra = {}) => ({
  core,
  pipe,
  kind,
  work,
  line: 1,
  path: "",
  label: "op",
  ...extra,
});
const run = (sites) => ({
  ...scheduleCross(sites, rates),
  block: 0,
  blocks: 1,
  chip,
  rates,
  tensors: [],
  scenarios: [],
});
const flag = { flag: "2/1", cross: true };

test("Cross-core slack includes signal latency, tied paths and work concurrent with waits", () => {
  const r = run([
    event("Cube", "CUBE", "wait", 0, flag),
    event("Cube", "CUBE", "cube", 2000),
    event("Vector 0", "V", "move", 5),
    event("Vector 0", "V", "set", 0, flag),
    event("Vector 1", "V", "move", 5),
    event("Vector 1", "V", "set", 0, flag),
    event("Cube", "MTE2", "move", 2),
  ]);
  const path = crossPath(r);
  assert.equal(r.elapsed, 10);
  assert.deepEqual(path.slack, [0, 0, 0, 0, 0, 0, 8]);
  assert.equal(path.handoff, 3);
  assert.equal(path.tight[0].length, 2);
  assert.equal(path.masked, 5);
  assert.equal(path.covered[0], 5);
  assert.equal(r.crossWait, 8);
  assert.equal(
    path.chain.reduce((n, i) => n + r.steps[i].end - r.steps[i].start, path.handoff),
    10,
  );
  assert.equal(crossTrials(r).at(-1), 7);
});

test("A later released transfer inherits HBM serialization and propagates non-tight margins", () => {
  const r = run([
    event("Cube", "MTE2", "gm", 7),
    event("Vector 0", "MTE2", "gm", 6),
    event("Vector 1", "V", "move", 2),
    event("Vector 1", "V", "move", 3),
    event("Cube", "CUBE", "cube", 2000, { after: [1, 3] }),
  ]);
  const p = crossPath(r);
  assert.equal(r.elapsed, 15);
  assert.deepEqual(p.slack, [0, 0, 8, 8, 0]);
  assert.deepEqual(p.chain, [0, 1, 4]);
  assert.equal(p.tight[1][0].reason, "HBM queue");
  const snapshot = structuredClone(r);
  const [base, vector, cube, hbm, volume, sync] = crossTrials(r);
  assert.deepEqual([base, vector, sync], [15, 15, 15]);
  assert.ok(Math.abs(hbm - (13 / 1.2 + 2)) < 1e-8);
  assert.ok(Math.abs(cube - (13 + 2 / 1.2)) < 1e-8);
  assert.ok(Math.abs(volume - 12.4) < 1e-8);
  assert.deepEqual(r, snapshot);
});

test("Regular source slack respects a GM reservation filled in reverse source order", () => {
  const plan = {
    end: 12,
    spans: [
      [0, 6],
      [6, 12],
      [0, 4],
    ],
  };
  const tasks = [
    [2, resource.cube, 1, 0],
    [0, resource.gm, 1, 0, 0],
    [4, resource.gm, 1, 0],
  ];
  assert.deepEqual(criticalPath({ plan, tasks }).slack, [0, 0, 2]);
});

const block = (i) => {
  const work = [10, 6, 4, 0, 8][i];
  const opts = { ...rates, cores: 2 };
  const steps = work ? [event("Cube", "MTE1", "move", work)] : [];
  return {
    ...scheduleCross(steps, opts, { allowIdle: true }),
    rates: opts,
    block: i,
    blocks: 5,
    chip,
    tensors: [],
    scenarios: [],
  };
};
test("Grid aggregates by group, preserves idle blocks and recomputes each trial", async () => {
  const g = await crossGrid(block(0), block);
  assert.deepEqual(
    g.rows.map((r) => r.elapsed),
    [22, 6],
  );
  assert.deepEqual(
    g.rows.map((r) => r.count),
    [3, 2],
  );
  assert.deepEqual(
    g.rows.map((r) => r.active),
    [3, 1],
  );
  assert.deepEqual(g.slowest, [0]);
  assert.equal(g.mean, 14);
  assert.equal(g.min, 6);
  assert.equal(g.tail, 8);
  assert.equal(g.lastWavePct, 50);
  assert.equal(g.variants[4], 17.6);
  assert.equal(g.rows[0].longest, 0);
  const idle = await crossGrid({ ...block(3), blocks: 1, block: 0 }, () => assert.fail());
  assert.equal(idle.full, 0);
  assert.equal(idle.spread, null);
  assert.equal(idle.occupancy, null);
  assert.deepEqual(idle.slowest, []);
});
test("A failed or interrupted grid produces no partial totals", async () => {
  await assert.rejects(
    crossGrid(block(0), (i) => {
      if (i === 2) throw Error("missing input");
      return block(i);
    }),
    /Block 2 · missing input/,
  );
  assert.equal(await crossGrid(block(0), block, undefined, () => false), null);
});

const updated = `@T.prim_func
def mosaic(A:T.Tensor((5,16,16),"float16"), B:T.Tensor((5,16,16),"float16"), C:T.Tensor((5,16,16),"float32")):
    with T.Kernel(5) as block:
        left=T.alloc_l1((16,16),"float16")
        right=T.alloc_l1((16,16),"float16")
        out=T.alloc_l0c((16,16),"float32")
        with T.Cube():
            T.copy(A[block,:,:],left)
            T.ascend_cross_core_wait_flag(2,"PIPE_MTE1",6)
            T.gemm(left,right,out)
            T.ascend_cross_core_set_flag(2,"PIPE_M",8)
            T.copy(out,C[block,:,:])
        with T.Vector(2) as lane:
            half=T.alloc_shared((8,16),"float16")
            offset=lane*8
            T.copy(B[block,offset:offset+8,:],half)
            T.ascend_set_flag("MTE2_MTE3",0)
            T.ascend_wait_flag("MTE2_MTE3",0)
            T.copy(half,right[offset:offset+8,:])
            T.ascend_cross_core_set_flag(2,"PIPE_MTE3",6)
            T.ascend_cross_core_wait_flag(2,"PIPE_V",8)`;
const original = updated.replace("T.copy(B[block,offset:offset+8,:],half)", "$&\n            $&");
const parse = (raw, block = 0) => simulateCross(crossBundle(inspectPython(raw), 0), {}, chip, block);
test("A redundant load changes traffic and time on the same tensor interface", async () => {
  const a = parse(original),
    b = parse(updated);
  assert(compareScope(a, b));
  assert.equal(blockWork(a).hbm - blockWork(b).hbm, 512);
  assert.ok(b.elapsed < a.elapsed);
  assert.throws(() => compareScope(a, parse(updated, 1)), /same chip/);
  assert.throws(() => compareScope(a, parse(updated.replace("(5,16,16)", "(6,16,16)"))), /Tensor shapes/);
  assert.equal(compareScope(a, parse(updated.replace("Kernel(5)", "Kernel(4)"))), false);
  const grid = await crossGrid(b, (i) => parse(updated, i));
  assert.equal(grid.full, b.elapsed);
  assert.equal(grid.active, 5);
  assert.equal(grid.spread, 0);
  assert.equal(grid.occupancy, (100 * 5) / b.rates.cores);
});
