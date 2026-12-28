import test from "node:test";
import assert from "node:assert/strict";
import { inspectPython } from "../collector/python.ts";
import { analyzeGrid } from "../collector/source.ts";
import { hasEngineScopes, sourceStructure } from "../collector/structure.ts";
import { inputPlan } from "../collector/input-plan.ts";
import { suggestions } from "../collector/shapes.ts";
import { analyzeTir } from "../viewer/tir.ts";
import { estimate, validGrid } from "../viewer/estimate.ts";
import { criticalPath } from "../viewer/diagnostics.ts";

const chip = "Ascend 950PR";
const run = async (source, inputs = {}) => {
  const file = inspectPython(source);
  return analyzeGrid(file, file.kernels[0], "prism.py", { block: 0, chip, inputs });
};

const split = `@T.macro
def gather(data,tile):
    T.copy(data,tile)
    T.ascend_cross_core_set_flag(2,"PIPE_MTE2",7)

@T.prim_func
def prism(X:T.Tensor((8,), "float32"), Y:T.Tensor((8,), "float32")):
    with T.Kernel(1):
        panel = T.alloc_l1((8,),"float32")
        result = T.alloc_shared((8,),"float32")
        with T.Cube():
            for i in T.serial(8):
                gather(X,panel)
        with T.Vector(2) as lane:
            T.ascend_cross_core_wait_flag(2,"PIPE_V",7)
            external_transform(panel,result)
            T.copy(result,Y)`;

test("Split scopes preserve call bindings, unknown operations and signal expressions without scheduling", async () => {
  const file = inspectPython(split),
    k = file.kernels[0];
  assert.ok(hasEngineScopes(file, k));
  const m = sourceStructure(file, k);
  assert.deepEqual(m.missing, ["external_transform"]);
  assert.deepEqual(
    m.sites.map((s) => s.engine),
    ["MTE2", "Signal", "Signal", "External", "MTE3"],
  );
  assert.deepEqual(m.sites[0].reads, ["X"]);
  assert.deepEqual(m.sites[0].writes, ["panel"]);
  assert.equal(m.sites[0].owner, "Cube");
  assert.equal(m.sites[2].owner, "Vector");
  assert.ok(m.sites[2].event.includes("PIPE_V"));
  assert.equal(m.spaces.get("panel"), "L1");
  assert.deepEqual(m.sites.at(-1).writes, ["Y"]);
  assert.equal(m.truncated, false);
  await assert.rejects(run(split), /split engine scope/);
});

const parallel = `def steps():
    @T.macro
    def brush(src,dst,base):
        with T.SimtVF(threads=16):
            for lane in T.Parallel(16):
                pixel = base + lane
                if lane < 12:
                    dst[pixel] = T.cast(src[pixel], "float32")
    @T.macro
    def unused():
        pass
    return brush, unused

def build():
    paint, _ = steps()
    @T.prim_func
    def shade(X:T.Tensor((32,), "float16"),Y:T.Tensor((32,),"float32")):
        with T.Kernel(2) as group:
            paint(X,Y,group*16)
    return shade`;

test("A macro factory can export parallel global accesses without inventing a local buffer or DMA", async () => {
  const f = await run(parallel),
    m = analyzeTir(f),
    t = estimate(m);
  assert.deepEqual(f.steps[0].direct, [24, 48]);
  assert.deepEqual([m.read, m.write, t.plan.read, t.plan.write], [24, 48, 24, 48]);
  assert.equal(m.local.length, 0);
  assert.equal(t.complete, true);
  assert.equal(t.plan.overall.transfer, 0);
  assert.ok(t.plan.end > 0);
  assert.doesNotThrow(() => criticalPath(t, m));
  assert.ok(validGrid(f.source.grid, 2));
  const bad = structuredClone(f);
  bad.steps[0].direct = [0, 48];
  assert.throws(() => analyzeTir(bad), /direct Vector traffic/);
  await assert.rejects(run(parallel.replace("base + lane", "base + lane + 32")), /Invalid slice/);
});

test("A data-dependent predicate reports a conservative union of branches", async () => {
  const f = await run(parallel.replace("if lane < 12:", "if src[pixel] > 0:"));
  assert.deepEqual(f.steps[0].direct, [64, 64]);
  assert.match(f.steps[0].programNote, /upper estimates/);
});

test("A scalar macro resolves a bounded while loop, a missing optional value and a default argument", async () => {
  const raw = `def make():
    @T.macro
    def prefix(missing,width=8):
        n=T.alloc_var("int32", init=0)
        while n < width:
            n = n + 2
        return T.if_then_else(missing is None,n,1)
    @T.prim_func
    def shift(X:T.Tensor((16,), "float32"),Y:T.Tensor((16,), "float32")):
        with T.Kernel(1):
            length=2*prefix(None)
            line=T.alloc_shared((length,), "float32")
            with T.Task():
                T.copy(X,line)
                T.copy(line,Y)
    return shift`;
  assert.equal(analyzeTir(await run(raw)).read, 64);
  await assert.rejects(run(raw.replace("n + 2", "n + 0")), /4,096/);
});

test("Input examples follow the chosen factory branch and scaled dense strides", () => {
  const file = inspectPython(`BANDS=5
def factory(width,wide=False):
    span=BANDS*width
    if wide:
        @T.prim_func
        def color(X:T.StridedTensor((3,span),(pitch,1),"float32")):
            with T.Kernel(1):
                line=T.alloc_shared((span,),"float32")
                T.copy(X[0,:],line)
        return color`);
  const plan = inputPlan({ file, name: "color.py" });
  assert.equal(plan.seeds.get("wide").value, "True");
  assert.equal(suggestions(plan.fields, { width: "12" }, chip, false).get("pitch"), "60");
});
