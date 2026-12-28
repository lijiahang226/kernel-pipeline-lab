import test from "node:test";
import assert from "node:assert/strict";
import { inspectPython } from "../collector/python.ts";
import { inputPlan } from "../collector/input-plan.ts";
import { rowInputs, suggestions } from "../collector/shapes.ts";

const source = (raw) => ({ name: "example.py", file: inspectPython(raw) });
const values = (plan) => Object.fromEntries([...plan.seeds].map(([k, s]) => [k, s.value]));
const factory = (args, check = "", calls = "") =>
  source(`BASE = 32
def build(${args}):
    ${check}
    @T.prim_func
    def op(A: T.Tensor((${args.includes("TOKENS") ? "TOKENS" : "tokens"}, heads), "float32")):
        pass
    return op
${calls}`);

test("defaults fold safe constants, identify tensor dimensions and skip placeholders", () => {
  const plan = inputPlan(factory("tokens, /, heads=BASE//2, *, tile=BASE*2, flag:bool=False"));
  assert.deepEqual(values(plan), { tokens: "73", heads: "16", tile: "64", flag: "False" });
  assert.deepEqual([...plan.main], ["tokens", "heads"]);
  assert.equal(plan.seeds.get("tile").origin, "Default L2");
  assert.equal(plan.seeds.get("tokens").origin, "Example");
});

test("complete source calls preserve argument tuples and ignore unsupported or shadowed calls", () => {
  const plan = inputPlan(
    factory(
      "tokens, /, heads, *, tile=BASE",
      "assert heads in (8,16)",
      `
WIDTH = BASE*2
build(WIDTH, 16)
build(64, heads=16)
build(128, heads=8, tile=64)
build(256,8,32)
build(tokens=512,heads=16)
build(external(),8)
build(256,32)
def unrelated(build):
    build(256,16)`,
    ),
  );
  assert.deepEqual(
    plan.quick({}).map((c) => c.values),
    [
      { tokens: "64", heads: "16", tile: "32" },
      { tokens: "128", heads: "8", tile: "64" },
    ],
  );
  assert.deepEqual(values(plan), plan.quick({})[0].values);
  assert.match(plan.seeds.get("tokens").origin, /Call L/);
});

test("literal types and direct assertions constrain choices without extra input fields", () => {
  const plan = inputPlan(
    source(`@T.prim_func
def op(dtype: typing.Literal["float16","float32"], width: Literal[32,64,128], enabled: Literal[True,False]):
    assert width in [64,128]
    assert dtype == "float32"`),
  );
  assert.deepEqual(
    plan.fields.map((f) => f.name),
    ["dtype", "width", "enabled"],
  );
  assert.deepEqual(values(plan), { dtype: "float32", width: "64", enabled: "True" });
  assert.deepEqual(plan.options.get("width"), ["64", "128"]);
});

test("shared fields expose distinct defaults and never invent a common enum", () => {
  const a = factory("tokens=64, heads=8", "assert heads in (8,16)");
  const b = factory("TOKENS=128, heads=16", "assert heads in (16,32)");
  const plan = inputPlan(a, b);
  assert.equal(plan.differences.get("tokens"), "A = 64 · B = 128");
  assert.equal(plan.seeds.get("heads").value, "16");
  assert.deepEqual(plan.limits.get("heads"), ["16"]);
  const other = inputPlan(a, factory("tokens, heads", "assert heads == 32"));
  assert.deepEqual(other.limits.get("heads"), []);
  assert(!other.seeds.has("heads"));
});

test("examples respect shared divisibility and update with the current tile", () => {
  const plan = inputPlan(
    factory("tokens, heads, chunk_size=48", "assert tokens % chunk_size == 0"),
    factory("tokens, heads", "assert tokens % 32 == 0"),
  );
  assert.equal(plan.multiple("tokens", { chunk_size: "48" }), 96);
  assert.equal(plan.seeds.get("tokens").value, "96");
  assert.deepEqual(
    plan.quick({ chunk_size: "64" }).map((c) => c.values.tokens),
    ["64", "128", "256"],
  );
});

test("an unknown scalar or control stays blank, a direct tensor dimension gets an editable example", () => {
  const plan = inputPlan(
    source(`def make(length, config, scale=unknown()):
    @T.prim_func
    def op(A: T.Tensor((length,), "float32"), Flags: T.Tensor((1,), "int32")):
        value = Flags[0]
    return op`),
  );
  assert.deepEqual(values(plan), { length: "128" });
  assert.equal(plan.fields.find((f) => f.name === "Flags").kind, "array");
});

test("Target changes update only generated group counts and keep manual and row inputs", () => {
  const fields = [{ name: "cores", kind: "number" }];
  const sheet = { columns: ["cores"], rows: [[""], ["11"]] };
  for (const [chip, groups] of [
    ["Ascend 950DT (36C)", 36],
    ["Ascend 950PR", 32],
    ["Ascend 950PR (28C)", 28],
  ]) {
    for (const mixed of [true, false]) {
      const read = (index, edited) =>
        rowInputs(fields, { cores: "9" }, new Set(edited), sheet, index, chip, mixed).cores;
      assert.equal(read(0, []), mixed ? groups : 2 * groups);
      assert.equal(read(0, ["cores"]), 9);
      assert.equal(read(1, ["cores"]), 11);
      assert.equal(suggestions([{ ...fields[0], initial: "7" }], {}, chip, mixed).has("cores"), false);
    }
  }
});

test("tile examples reuse per-row derivation and preserve custom arrays", () => {
  const plan = inputPlan(
    source(`def make(tokens, sequences, chunk_size=64, cores=None):
    @T.prim_func
    def op(CuTokens: T.Tensor((sequences+1,), "int32")):
        n = CuTokens[1]
    return op`),
  );
  const initial = values(plan),
    chip = "Ascend 910B";
  const config = { ...initial, ...Object.fromEntries(suggestions(plan.fields, initial, chip, true)) };
  const sheet = { columns: ["tokens"], rows: plan.quick(config).map((c) => [c.values.tokens]) };
  assert.deepEqual(sheet.rows, [["64"], ["65"], ["128"]]);
  for (const [i, [n]] of sheet.rows.entries()) {
    const row = rowInputs(plan.fields, config, new Set(), sheet, i, chip, true);
    assert.deepEqual(row.CuTokens, [0, Number(n)]);
    assert.equal(row.cores, 24);
  }
  assert.deepEqual(
    rowInputs(plan.fields, config, new Set(["CuTokens"]), sheet, 1, chip, true).CuTokens,
    [0, 73],
  );
});
