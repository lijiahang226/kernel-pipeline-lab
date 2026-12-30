import test from "node:test";
import assert from "node:assert/strict";
import { inspectPython } from "../collector/python.ts";
import { inputModules, withInputContext } from "../collector/input-context.ts";
import { inputPlan } from "../collector/input-plan.ts";
import { crossBundle } from "../collector/cross-input.ts";
import { simulateCross } from "../collector/cross-source.ts";
import { suggestions } from "../collector/shapes.ts";
import { checkScenarios, candidates } from "../collector/scenarios.ts";

const chip = "Ascend 910B";
const source = (raw, ...helpers) => ({
  name: "brush.py",
  file: withInputContext(inspectPython(raw), "brush.py", helpers),
});
const imports = `from .palette import (SPAN as EDGE, TINT)
def make(rows):
    @T.prim_func
    def draw(A:T.Tensor((rows, EDGE), "int32")):
        with T.Kernel(rows) as b:
            line = T.alloc_shared((TINT,), "int32")
            T.copy(A[b, :], line)
    return draw`;
const palette = (n) => ({
  name: "palette.py",
  raw: "BASE = " + n + "\nSPAN = BASE * torch.int32.itemsize\nTINT = unknown()",
});

test("sibling values follow named imports, aliases and each revision independently", () => {
  const before = source(imports, palette(5)),
    after = source(imports, palette(7));
  assert.deepEqual(inputModules(before.file), ["palette.py"]);
  const plan = inputPlan(before);
  assert.deepEqual(plan.seeds.get("EDGE"), { value: "20", origin: "Import · palette.py" });
  assert.ok(!plan.seeds.get("TINT")?.origin.startsWith("Import"));
  const paired = inputPlan(before, after);
  assert.equal(paired.seeds.get("A.EDGE").value, "20");
  assert.equal(paired.seeds.get("B.EDGE").value, "28");
  assert.equal(
    inputPlan(source(imports, { name: "random.py", raw: "EDGE=2" })).seeds.get("EDGE")?.origin,
    "Example",
  );
  assert.throws(() => source(imports, palette(1), palette(2)), /distinct/);
});

const draw = `def prepare(rows, grain):
    @T.prim_func
    def paint(A:T.Tensor((rows,grain),"float32")):
        pass
    return paint`;
const host = (raw) => ({ name: "caller.py", raw: "from .brush import prepare as run\n" + raw });

test("caller literals must agree and belong to the selected factory", () => {
  assert.equal(inputPlan(source(draw, host("run(37, grain=5)"))).seeds.get("rows").value, "37");
  const conflict = inputPlan(source(draw, host("run(37, 5)\nrun(41, 5)")));
  assert.equal(conflict.seeds.get("rows").origin, "Example");
  assert.equal(conflict.seeds.get("grain").value, "5");
  assert.equal(inputPlan(source(draw, host("run(7, grain=2, rows=6)"))).seeds.get("rows").origin, "Example");
  assert.equal(
    inputPlan(
      source(draw, { name: "elsewhere.py", raw: "from .other import prepare\nprepare(7, 6)" }),
    ).seeds.get("rows").origin,
    "Example",
  );
});

test("ordered host tilings follow the selected extent without overriding explicit values", () => {
  const dispatch = host(`class Bin(NamedTuple):
    ceiling: int
    grain: int

BINS = (Bin(10,3), Bin(40,9))
def choose(rows):
    spec=next(b for b in BINS if rows <= b.ceiling)
    return run(rows,spec.grain)`);
  const { fields } = inputPlan(source(draw, dispatch));
  const pick = (rows, fixed) => suggestions(fields, { rows: String(rows) }, chip, false, fixed).get("grain");
  assert.equal(pick(10), "3");
  assert.equal(pick(11), "9");
  assert.equal(pick(41), undefined);
  assert.equal(pick(4, new Set(["grain"])), undefined);
  const unordered = { ...dispatch, raw: dispatch.raw.replace("40,9", "5,9") };
  assert.equal(inputPlan(source(draw, unordered)).fields.find((f) => f.name === "grain").host, undefined);
});

test("tuple aliases and integer expressions derive dense strides and storage bounds", () => {
  const { fields } = inputPlan(
    source(`def atlas(count, bands, pad, width, line_step, plane_step, storage):
    assert count * bands < storage
    pixels = (width + pad) * 2
    shape = (count, bands, pixels)
    jumps = (plane_step, line_step, 1)
    @T.prim_func
    def show(A:T.StridedTensor(shape,jumps,"int32")):
        pass
    return show`),
  );
  const values = { count: "5", bands: "3", pad: "2", width: "7", storage: "1" };
  const generated = suggestions(fields, values, chip, false);
  assert.equal(generated.get("storage"), "16");
  assert.equal(generated.get("line_step"), "18");
  assert.equal(generated.get("plane_step"), "54");
  const edited = suggestions(
    fields,
    { ...values, line_step: "21" },
    chip,
    false,
    new Set(["line_step", "storage"]),
  );
  assert.equal(edited.get("plane_step"), "63");
  assert.ok(!edited.has("storage"));
});

const grid = `def painter(rows):
    @T.prim_func
    def show(A:T.Tensor((rows,8),"float32")):
        with T.Kernel(4) as i:
            row = T.alloc_shared((8,), "float32")
            if i < rows // 64:
                T.copy(A[i, :],row)
                T.copy(row,A[i, :])
    return show`;

test("bounded trials rank active samples, keep explicit calls and support cancellation", async () => {
  const b = crossBundle(inspectPython(grid), 0);
  const { best, checked } = await checkScenarios(b, chip);
  assert.equal(checked[0].active, 1);
  assert.equal(best.active, 3);
  assert.equal(best.tested, 3);
  assert.ok(best.inputs.rows >= 256);
  const locked = crossBundle(inspectPython(grid + "\npainter(96)"), 0);
  assert.deepEqual(
    candidates(locked, chip).map((c) => c.inputs.rows),
    [96],
  );
  assert.deepEqual((await checkScenarios(b, chip, () => false)).checked, []);
  const delayed = crossBundle(inspectPython(grid.replace("i < rows // 64", "i > 1")), 0);
  assert.equal((await checkScenarios(delayed, chip)).best.block, 2);
});

test("a trial can reach a guarded path without weakening an imported threshold", async () => {
  const { file } = source(
    `from .palette import LIMIT
@T.prim_func
def stencil(A:T.Tensor((4,8),"float32"), Mark:T.Tensor((4,),"int32")):
    with T.Kernel(4) as i:
        tile = T.alloc_shared((8,),"float32")
        size = (Mark[i] + 2) // 3
        if size > LIMIT:
            T.copy(A[i,:],tile)
            T.copy(tile,A[i,:])`,
    { name: "palette.py", raw: "LIMIT = 12" },
  );
  const { checked, best } = await checkScenarios(crossBundle(file, 0), chip);
  assert.equal(checked[0].active, 0);
  assert.ok(checked.every((s) => s.inputs.LIMIT === 12));
  assert.equal(best.active, 3);
  assert.equal(best.inputs.Mark[0], 37);
});

test("early factory returns give each entry its own branch controls", () => {
  const side = source(`def make(fast: bool = True):
    if fast:
        @T.prim_func
        def stamp():
            pass
        return stamp
    @T.prim_func
    def trace():
        pass
    return trace`);
  assert.equal(inputPlan(side).seeds.get("fast").value, "True");
  assert.equal(inputPlan({ ...side, index: 1 }).seeds.get("fast").value, "False");
});

test("cross-core strided inputs reject short rows before sampling", () => {
  const b = crossBundle(
    inspectPython(`@T.prim_func
def stripe(A:T.StridedTensor((3,7),(delta,1),"float16")):
    with T.Kernel(3) as i:
        row=T.alloc_shared((7,),"float16")
        with T.Cube():
            T.copy(A[i,:],row)
        with T.Vector(2) as lane:
            T.copy(row,A[i,:])`),
    0,
  );
  assert.throws(() => simulateCross(b, { delta: 2 }, chip, 0), /must be at least 7/);
});
