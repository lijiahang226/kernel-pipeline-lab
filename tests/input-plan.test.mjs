import test from "node:test";
import assert from "node:assert/strict";
import { inspectPython } from "../collector/python.ts";
import { fillBlanks, inputPlan } from "../collector/input-plan.ts";
import { rowInputs, suggestions, read } from "../collector/shapes.ts";
import { analyzeGrid } from "../collector/source.ts";
import { analyzePair } from "../collector/source-pair.ts";
import { presetKey, scalarValues } from "../viewer/input-presets.ts";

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

const striped = () =>
  source(`def compose(row_stride, stack_stride, q_len, num_kv_heads, block_q, use_bias, cores, eps: T.float32, tile: int = 16, gain=0.25):
    batch, columns = [T.dynamic(symbol) for symbol in ("batch", "columns")]
    aligned = 1 << (q_len - 1).bit_length()
    padded = tilelang.next_power_of_2(aligned)
    @T.prim_func
    def paint(Source: T.StridedTensor((batch, q_len, columns), (stack_stride, row_stride, 1), "float32"),
              Target: T.Buffer(shape=(batch, q_len, columns), dtype="float32"),
              Flags: T.Tensor((batch,), "int32")):
        with T.Kernel(batch) as i:
            row = T.alloc_shared((columns,), "float32")
            if Flags[i]:
                T.copy(Source[i, 0, :], row)
                T.copy(row, Target[i, 0, :])
    return paint`);

test("dynamic dimensions, typed scalars and dense strides give a runnable example without Python", async () => {
  const side = striped(),
    plan = inputPlan(side);
  const seed = values(plan);
  assert.deepEqual(seed, {
    q_len: "128",
    num_kv_heads: "8",
    block_q: "64",
    use_bias: "0",
    eps: "0.000001",
    tile: "16",
    gain: "0.25",
    batch: "1",
    columns: "128",
  });
  const chip = "Ascend 950DT";
  const inputs = rowInputs(plan.fields, seed, new Set(), { columns: [], rows: [[]] }, 0, chip, false);
  assert.deepEqual(
    [inputs.row_stride, inputs.stack_stride, inputs.cores, inputs.Flags],
    [128, 16384, 64, [1]],
  );
  const file = side.file;
  const run = await analyzeGrid(file, file.kernels[0], side.name, { chip, block: 0, inputs });
  assert.equal(run.steps.length, 2);
  assert.equal(read({ kind: "float", name: "gain" }, "1e-6"), 0.000001);
  assert.throws(() => read({ kind: "float", name: "gain" }, "5e999"), /finite/);
  assert.throws(() => read({ kind: "number", name: "size" }, "1.5"), /integer/);
});

test("regenerate automatic inputs by row, including outer strides when the inner stride was edited", () => {
  const plan = inputPlan(striped(), striped());
  const sheet = {
    columns: ["batch", "q_len", "columns", "row_stride"],
    rows: [
      ["3", "10", "12", ""],
      ["2", "6", "24", "32"],
    ],
  };
  const launch = (i, edits) =>
    rowInputs(
      plan.fields,
      { ...values(plan), row_stride: "48", Flags: "[0,1,0]" },
      new Set(edits),
      sheet,
      i,
      "Ascend 950PR (28C)",
      false,
    );
  const first = launch(0, []),
    second = launch(1, ["row_stride"]);
  assert.deepEqual([first.row_stride, first.stack_stride, first.Flags], [12, 120, [1, 1, 1]]);
  assert.deepEqual([second.row_stride, second.stack_stride, second.Flags], [32, 192, [1, 1]]);
  const manual = launch(0, ["row_stride", "Flags"]);
  assert.deepEqual([manual.row_stride, manual.stack_stride, manual.Flags], [48, 480, [0, 1, 0]]);
});

test("infer only bounded, recognized control vectors and leave other data alone", () => {
  const plan = inputPlan(
    source(`def make(batch, num_tokens):
    @T.prim_func
    def line(CuSeqLens: T.Tensor((batch+1,), "int32"), Lengths: T.Tensor((batch,), "int32"),
             Pos: T.Tensor((num_tokens,), "int32"), Arbitrary: T.Tensor((batch,), "int32"),
             Mask: T.Tensor((batch,2), "int32")):
        x = CuSeqLens[0] + Lengths[0] + Pos[0] + Arbitrary[0] + Mask[0,0]`),
  );
  const generate = (num_tokens) =>
    Object.fromEntries(suggestions(plan.fields, { batch: "2", num_tokens }, "Ascend 910B", false));
  assert.deepEqual(generate("5"), { CuSeqLens: "[0,2,5]", Lengths: "[2,3]", Pos: "[0,1,2,3,4]" });
  assert(!Object.hasOwn(generate("1025"), "Pos"));
});

test("config properties are inputs, method names and comprehension targets are not", () => {
  const plan = inputPlan(
    source(`from contextlib import nullcontext
def make(pool, cfg):
    level = pool.bit_length()
    stage = nullcontext
    @T.prim_func
    def image(A: T.Buffer((cfg.block_m,cfg.block_n), "float16")):
        with T.Kernel(cfg.num_blocks) as tile:
            pass`),
  );
  assert.deepEqual(plan.fields.map((f) => f.name).sort(), [
    "cfg.block_m",
    "cfg.block_n",
    "cfg.num_blocks",
    "pool",
  ]);
  assert.deepEqual(values(plan), { "cfg.block_m": "64", "cfg.block_n": "64" });
  assert.equal(suggestions(plan.fields, values(plan), "Ascend 950PR", true).get("cfg.num_blocks"), "32");
});

test("local defaults are scoped to source content, entry, origin and file order and exclude arrays", () => {
  const a = { ...striped(), digest: "a".repeat(64) },
    b = { ...a, digest: "b".repeat(64) };
  const keys = [
    presetKey(a),
    presetKey({ ...a, index: 1 }),
    presetKey({ ...a, ref: {} }),
    presetKey(b),
    presetKey(a, b),
    presetKey(b, a),
  ];
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(presetKey(striped()), undefined);
  assert(!keys.some((k) => k.includes(a.name)));
  const fields = inputPlan(a).fields;
  assert.deepEqual(scalarValues(fields, { batch: "3", Flags: "[1,1,0]", unknown: "4" }), { batch: "3" });
  assert.throws(() => scalarValues(fields, { batch: "bad" }), /integer/);
});

const trialSource = `import torch

def paint(mode: str, scalar: float, level, batch, row_stride, width=32, enabled: bool=True, dtype=torch.float32):
    lanes = width * torch.int32.itemsize // dtype.itemsize
    @T.prim_func
    def stencil(Control: T.Tensor((batch, 3), "int32"), A: T.Tensor((lanes,),dtype), B: T.Tensor((lanes,),dtype)):
        with T.Kernel(1) as i:
            v = Control[0, 0]
            row = T.alloc_shared((lanes,), dtype)
            T.copy(A, row)
            T.copy(row, B)
    return stencil`;

test("one click fills all field kinds, preserves entered values and sizes the controls for each row", async () => {
  const side = source(trialSource),
    plan = inputPlan(side),
    chip = "Ascend 950DT";
  const current = { ...values(plan), batch: "2", level: "7", enabled: "", dtype: "", width: "" };
  const filled = fillBlanks(plan, current, chip, false);
  assert(!filled.has("level") && !filled.has("batch"));
  assert.equal(filled.get("mode").origin, "Trial");
  assert.equal(filled.get("width").value, "32");
  assert.equal(filled.get("enabled").value, "True");
  assert.equal(filled.get("dtype").value, "float32");
  assert.equal(filled.get("Control").value, "[0,0,0,0,0,0]");
  const defaults = { ...current, ...Object.fromEntries([...filled].map(([k, v]) => [k, v.value])) };
  assert.equal(fillBlanks(plan, defaults, chip, false).size, 0);
  const inputs = rowInputs(
    plan.fields,
    defaults,
    new Set(["level"]),
    { columns: ["batch"], rows: [["3"]] },
    0,
    chip,
    false,
  );
  assert.deepEqual(inputs.Control, Array(9).fill(0));
  const report = await analyzeGrid(side.file, side.file.kernels[0], side.name, { chip, block: 0, inputs });
  assert.equal(report.buffers.find((b) => b.name === "A").bytes, 128);
  assert.equal(report.steps.length, 2);
});

test("trial values respect active constraints and bound large arrays", () => {
  const p = inputPlan(
    source(`def make(count, tile=16, detail: str="a"):
    assert count % tile == 0
    @T.prim_func
    def paint(Controls: T.Tensor((count, 200000), "int32")):
        x = Controls[0,0]`),
  );
  const filled = fillBlanks(p, { tile: "13", count: "", detail: "keep" }, "Ascend 910B", false);
  assert.equal(Number(filled.get("count").value) % 13, 0);
  assert.equal(filled.get("Controls").value, "[0]");
  assert(!filled.has("detail"));
  assert(!filled.has("tile"));
});

test("fold torch itemsize in defaults and show an exact source snippet for unknown attributes", async () => {
  const raw =
    "import torch\n" +
    "\n".repeat(111) +
    `def make(unit=torch.int32.itemsize):
    size = unit * torch.int16.itemsize
    @T.prim_func
    def line(A: T.Buffer((size,), "float32"), B: T.Buffer((size,), "float32")):
        with T.Kernel(1) as i:
            tmp = T.alloc_shared((size,), "float32")
            T.copy(A,tmp)
            T.copy(tmp,B)
    return line`;
  const plan = inputPlan(source(raw));
  assert.deepEqual(values(plan), { unit: "4" });
  const run = async (code) => {
    const { file, name } = source(code);
    return analyzeGrid(file, file.kernels[0], name, { chip: "Ascend 910B", block: 0, inputs: { unit: 4 } });
  };
  const result = await run(raw);
  assert.equal(result.buffers.find((b) => b.name === "A").bytes, 32);
  await assert.rejects(run(raw.replace("int16", "unavailable")), (e) => {
    assert.match(e.message, /Python L114 .*Unsupported expression/);
    assert.deepEqual(e.snippet, ["size = unit * ", "torch.unavailable", ".itemsize"]);
    return true;
  });
  assert.throws(
    () => read({ name: "width", kind: "number" }, "wrong"),
    (e) => e.field === "width",
  );
});

const handleSource = `def scan(height, span, dtype="float16"):
    @T.prim_func
    def shade(pixels: T.handle, output: T.handle):
        Bright = T.match_buffer(output, shape=(height, span), dtype=dtype)
        Raw = T.match_buffer(pixels, (height, span), dtype)
        with T.Kernel(height) as row:
            line = T.alloc_shared((span,), dtype)
            T.copy(Raw[row, :], line)
            T.copy(line, Bright[row, :])
    return shade`;

test("match_buffer maps handles to GM buffers and preserves the formal interface across versions", async () => {
  const direct = source(`def scan(height, span, dtype="float16"):
    @T.prim_func
    def shade(pixels: T.Tensor((height, span), dtype), output: T.Tensor((height, span), dtype)):
        with T.Kernel(height) as row:
            line = T.alloc_shared((span,), dtype)
            T.copy(pixels[row, :], line)
            T.copy(line, output[row, :])
    return shade`);
  const matched = source(handleSource);
  const plan = inputPlan(matched);
  assert.deepEqual(values(plan), { height: "128", span: "128", dtype: "float16" });
  assert.deepEqual(
    plan.fields.map((f) => f.name),
    ["height", "span", "dtype"],
  );
  const { before, after } = await analyzePair(direct, matched, {
    chip: "Ascend 950DT",
    block: 0,
    inputs: { height: 3, span: 64, dtype: "float16" },
  });
  assert.equal(before.source.signature, after.source.signature);
  assert.equal(after.steps.length, 2);
  assert.deepEqual(
    after.buffers.filter((b) => b.space === "GM").map((b) => [b.name, b.bytes]),
    [
      ["Bright", 384],
      ["Raw", 384],
    ],
  );
});

test("shape, dtype and stride errors identify the exact editable argument", async () => {
  const code = handleSource
    .replace("scan(height, span,", "scan(height, span, pitch,")
    .replace("pixels, (height, span), dtype)", "pixels, (height, span), dtype, strides=(pitch, 1))");
  const { file, name } = source(code);
  const plan = inputPlan({ file, name });
  assert.equal(
    suggestions(plan.fields, { span: "64", height: "2" }, "Ascend 950DT", false).get("pitch"),
    "64",
  );
  for (const [key, value] of [
    ["span", 0],
    ["height", -1],
    ["pitch", 32],
    ["dtype", "unknown"],
  ]) {
    const inputs = { height: 2, span: 64, pitch: 64, dtype: "float16", [key]: value };
    await assert.rejects(
      analyzeGrid(file, file.kernels[0], name, { chip: "Ascend 950DT", block: 0, inputs }),
      (err) => {
        assert.equal(err.invalid, key);
        assert.equal(err.snippet[1], key);
        return true;
      },
    );
  }
});

test("derived dimensions reference upstream inputs without blaming them for an invalid result", async () => {
  const { file, name } = source(
    handleSource
      .replace("scan(height, span,", "scan(height, samples,")
      .replace("    @T.prim_func", "    count = samples\n    span = count // 8\n    @T.prim_func"),
  );
  await assert.rejects(
    analyzeGrid(file, file.kernels[0], name, {
      chip: "Ascend 950DT",
      block: 0,
      inputs: { height: 2, samples: 4, dtype: "float16" },
    }),
    (err) => {
      assert.equal(err.invalid, undefined);
      assert.equal(err.snippet[1], "span");
      assert.ok(err.references.has("samples"));
      assert.ok(!err.references.has("height"));
      return true;
    },
  );
});

test("unsupported calls highlight the operator and retain related names without blaming any field", async () => {
  const { file, name } = source(
    handleSource.replace(
      "T.match_buffer(output, shape=(height, span), dtype=dtype)",
      "T.other_view(output,\n            (height, span), dtype)",
    ),
  );
  await assert.rejects(
    analyzeGrid(file, file.kernels[0], name, {
      chip: "Ascend 950DT",
      block: 0,
      inputs: { height: 3, span: 64, dtype: "float16" },
    }),
    (err) => {
      assert.equal(err.snippet[1], "T.other_view");
      assert.equal(err.invalid, undefined);
      for (const key of ["height", "span", "dtype"]) assert(err.references.has(key));
      return true;
    },
  );
});

test("handle controls have a shaped array field, and unsupported buffer regions stay explicit", async () => {
  const control = source(
    handleSource
      .replace("shade(pixels:", "shade(sel: T.handle, pixels:")
      .replace(
        "        Bright =",
        '        Flags = T.match_buffer(sel, (height,), "int32")\n        Bright =',
      )
      .replace("            line =", "            flag = Flags[row]\n            line ="),
  );
  const plan = inputPlan(control);
  assert.equal(
    suggestions(plan.fields, { height: "3", span: "64" }, "Ascend 950DT", false).get("Flags"),
    "[1,1,1]",
  );
  const run = (side, extra = {}) =>
    analyzeGrid(side.file, side.file.kernels[0], side.name, {
      chip: "Ascend 950DT",
      block: 0,
      inputs: { height: 3, span: 64, dtype: "float16", ...extra },
    });
  assert.equal((await run(control, { Flags: [1, 1, 1] })).steps.length, 2);
  await assert.rejects(run(control, { Flags: [1] }), (err) => err.invalid === "Flags");
  const region = source(handleSource.replace("T.match_buffer(pixels,", "T.match_buffer(pixels[0:1],"));
  await assert.rejects(run(region), /Unsupported T.match_buffer source/);
});
