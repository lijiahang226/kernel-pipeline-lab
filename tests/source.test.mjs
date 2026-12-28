import assert from "node:assert/strict";
import test from "node:test";
import { inspectPython } from "../collector/python.ts";
import { analyzePython } from "../collector/source.ts";
import { analyzeTir } from "../viewer/tir.ts";
import { review } from "../viewer/review.ts";
import { agentBrief } from "../viewer/brief.ts";
import { readReport } from "../viewer/review-compare.ts";
import { readFileSync } from "node:fs";

const mixed = `import unrelated_module
from external import TILE
def factory(blocks: int, state: str = "float32"):
    length = T.dynamic("length")
    half = TILE // 2
    @T.macro
    def relay(source, scratch, out):
        T.copy(source, scratch)
        with T.SimdVF():
            x = T.simd.vld(scratch[0, 0])
            T.simd.vsts(out[0, 0], x)

    @T.prim_func
    def apply(A: T.Tensor((TILE, TILE), state), B: T.Tensor((TILE, TILE), state), Live: T.Tensor((blocks,), "bool"), C: T.Tensor((length, TILE), state)):
        with T.MixedKernel(blocks, sids=2) as (block, lane):
            v = T.alloc_shared((TILE, TILE), state)
            w = T.alloc_shared((half, TILE), state)
            left = T.alloc_l1((TILE, TILE), state)
            right = T.alloc_l1((TILE, TILE), state)
            a = T.alloc_l0a((TILE, TILE), state)
            b = T.alloc_l0b((TILE, TILE), state)
            acc = T.alloc_l0c((TILE, TILE), state)
            if Live[block]:
                relay(A, v, w)
                T.dual_copy(w, left)
                T.copy(B, right)
                T.copy(left, a)
                T.copy(right, b)
                for rep in T.Serial(2):
                    T.gemm(a, b, acc, clear_accum=rep == 0)
                start = block * TILE
                T.copy(acc, C[start:start + TILE, :])
`;
const inputs = { length: 32, blocks: 2, TILE: 16, state: "float32", Live: [1, 0] };
function run(raw = mixed, overrides = {}, block = 0, index = 0) {
  const file = inspectPython(raw);
  return analyzePython(file, file.kernels[index], "example.py", {
    chip: "Ascend 950DT",
    block,
    inputs: { ...inputs, ...overrides },
  });
}

test("Python · a SIMD namespace and a nested store macro preserve UB aliasing and register data flow", async () => {
  const raw = `from tilelang.ascend.language import simd as V
def make():
    @T.macro
    def push(dst, item):
        V.vsts(dst[0], item)
    @T.prim_func
    def shade(X: T.Tensor((64,), "float32"), Y: T.Tensor((64,), "float32")):
        with T.Kernel(1):
            a = T.alloc_shared((64,), "float32")
            b = T.alloc_shared((64,), "float32")
            T.copy(X, a)
            T.clear(b)
            pixels = T.view(b, (256,), dtype=T.float8_e4m3fn)
            with T.SimdVF():
                x = V.vld(a[0])
                y = x if a.shape[0] in (32,64) else V.vneg(x)
                push(b, y)
            T.copy(b, Y)
    return shade`;
  assert.deepEqual(inspectPython(raw).kernels[0].fields, []);
  const f = await run(raw);
  assert.equal(f.buffers.length, 4);
  assert.equal(f.steps.length, 4);
  assert.equal(f.source.programs[0].code.length, 2);
  assert.equal(analyzeTir(f).read, 256);
  await assert.rejects(run(raw.replace("(256,)", "(255,)")), /Invalid view or size/);
});

test("Python · persistent workers skip padding and stepped serial loops retain each visited region", async () => {
  const raw = `@T.prim_func
def tiles(X: T.Tensor((2,5,16),"float16"), Y: T.Tensor((2,5,16),"float16")):
    with T.Kernel(2) as worker:
        buf = T.alloc_shared((16,), "float16")
        for i, j in T.Persistent([2,5],2,worker,group_size=2):
            T.copy(X[i,j,:],buf)
            T.copy(buf,Y[i,j,:])`;
  const first = await run(raw),
    second = await run(raw, {}, 1);
  const reads = (f) => f.steps.filter((_, i) => i % 2 === 0).map((s) => s.region);
  assert.equal(first.steps.length, 12);
  assert.equal(second.steps.length, 8);
  assert.equal(new Set([...reads(first), ...reads(second)]).size, 10);
  const serial = raw.replace(
    "for i, j in T.Persistent([2,5],2,worker,group_size=2):",
    "i = worker\n        for j in T.serial(0,5,2):",
  );
  const a = reads(await run(serial)),
    b = reads(await run(serial, {}, 1));
  assert.deepEqual(reads(first), [a[0], b[0], a[1], b[1], a[2], b[2]]);
  await assert.rejects(run(serial.replace("0,5,2", "0,5,0")), /positive loop step/);
});

test("Python · discover nested kernels, macros, dynamic shape, imported symbols and control tensors", async () => {
  const {
    kernels: [k],
  } = inspectPython(mixed);
  assert.equal(k.name, "apply");
  assert.equal(k.fields.find((f) => f.name === "state").initial, "float32");
  assert.deepEqual(k.fields.map((f) => f.name).sort(), Object.keys(inputs).sort());
  assert.equal(k.fields.find((f) => f.name === "Live").kind, "array");
  const f = await run();
  assert.equal(f.format, "kernel-pipeline/source-0.1");
  assert.equal(f.source.chip, "Ascend 950DT");
  const m = analyzeTir(JSON.parse(JSON.stringify(f)));
  assert.equal(m.read, 3072);
  assert.equal(m.overlap, 1024);
  assert.equal(m.write, 1024);
  assert.equal(f.steps[2].bridge, "Vector → Cube");
  assert.equal(f.steps[0].line, 8);
  assert.deepEqual(f.steps[6].dims, [16, 16, 16]);
  assert.deepEqual(f.steps[7].reads.slice(2), f.steps[6].writes);
  assert.ok(m.dependencies[7].includes(6));
  assert.equal(m.values.find((v) => v.from === 6).last, 7);
  assert.equal(review(m).ub.allocated, 1536);
  const brief = agentBrief(f, { index: 1 });
  assert.match(brief, /pythonLine/);
  assert.doesNotMatch(brief, /tirNode|unrelated_module/);
  assert.ok(!JSON.stringify(f).includes("import unrelated_module"));
  const other = await run(mixed, { Live: [1, 1] }, 1);
  assert.notEqual(other.steps.at(-1).region, f.steps.at(-1).region);
});

const vector = `@T.prim_func
def move(X: T.Tensor((N,), "float16"), Y: T.Tensor((N,), "float16")):
    with T.Kernel(1) as bid:
        s = T.alloc_shared((8,), "float16")
        t = T.alloc_shared((8,), "float16")
        T.annotate_buffer_versions({s: 2, t: 2})
        for j in T.Pipelined(N // 8, num_stages=2):
            T.copy(X[j*8:j*8 + 8], s)
            with T.SimtVF(threads=8):
                for p in T.Parallel(8):
                    t[p] = s[p] + s[p]
            T.copy(t, Y[j*8:j*8 + 8])
`;
test("Python · one-lane kernel, explicit rotation and multiple entries", async () => {
  const f = await run(mixed + "\n" + vector, { N: 24 }, 0, 1);
  assert.equal(f.sids, 1);
  assert.equal(f.steps.length, 9);
  assert.notDeepEqual(f.steps[0].writes, f.steps[3].writes);
  assert.deepEqual(f.steps[0].writes, f.steps[6].writes);
  const m = analyzeTir(f);
  assert.equal(m.read, 48);
  assert.equal(m.write, 48);
  assert.equal(m.local.length, 4);
  assert.match(review(m).scope, /1 Vector/);
  assert.doesNotMatch(review(m).scope, /Cube/);
});
test("Python · reject invalid paths, out-of-bounds shapes, unknown code and unsupported observations", async () => {
  await assert.rejects(run(mixed, {}, 1), /No active/);
  await assert.rejects(run(mixed, {}, 2), /Block must/);
  await assert.rejects(run(mixed, { length: 8 }), /Invalid slice/);
  await assert.rejects(run(mixed, { Live: [1] }), /entries for Live/);
  await assert.rejects(
    run(mixed.replace("T.copy(source, scratch)", "python_side_effect(source)"), { python_side_effect: 1 }),
    /Python L8.*Unsupported operation/,
  );
  await assert.rejects(run(mixed.replace("if Live[block]:", "if lane == 0:"), {}), /Divergent/);
  await assert.rejects(run(mixed.replace("T.Serial(2)", "T.Serial(5000)")), /4,096/);
  const f = await run();
  for (const extra of [
    { generated: f.sha256 },
    { activity: {} },
    { source: undefined },
    { format: "kernel-pipeline/tir-0.1" },
  ])
    assert.throws(() => analyzeTir({ ...f, ...extra }));
  assert.throws(() => inspectPython("print('empty')"), /prim_func/);
});

test("Python · standalone shell supports local Python and retains third-party notices", () => {
  const data = readFileSync(new URL("../index.html", import.meta.url));
  const html = data.toString();
  assert.match(html, /accept="\.py,/);
  for (const n of ["python", "common", "highlight", "lr"]) assert.ok(html.includes("/* @lezer/" + n + "\n"));
  assert.ok(readReport(data, "index.html").trace);
});
