import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inspectPython } from "../collector/python.ts";
import { analyzeGrid } from "../collector/source.ts";
import { analyzeTir } from "../viewer/tir.ts";
import { analyzeVector } from "../viewer/vector.ts";
import { agentBrief } from "../viewer/brief.ts";

async function analyze(raw) {
  const file = inspectPython(raw);
  const plan = await analyzeGrid(file, file.kernels[0], "example.py", {
    block: 0,
    chip: "Ascend 950DT",
    inputs: {},
  });
  const f = analyzeTir(JSON.parse(JSON.stringify(plan))).f;
  const step = f.steps.findIndex((t) => t.programs);
  const model = analyzeVector(f.source.programs[f.steps[step].programs[0]]);
  return { f, step, ...model };
}
const body = (lines, scope = "T.SimdVF()") => `@T.prim_func
def toy(X: T.Tensor((128,), "float32"), Y: T.Tensor((128,), "float32")):
    with T.Kernel(1):
        a=T.alloc_shared((128,), "float32")
        b=T.alloc_shared((128,), "float32")
        T.copy(X,a)
        T.copy(X,b)
        with ${scope}:
            ${lines.join("\n            ")}
        T.copy(b,Y)
`;
const mask = "m=T.vmi.create_mask(64,size=64)";
test("Vector · an imported VMI namespace preserves the dialect and memory effects", async () => {
  const code = body([mask, "x=T.vmi.vload(a[0],size=64)", "T.vmi.vstore(x,b[0],m)"]);
  const { f, read, write } = await analyze(
    "from tilelang.language import vmi as W\n" + code.replaceAll("T.vmi.", "W."),
  );
  assert.equal(f.source.programs[0].dialect, "VMI");
  assert.equal(read, 256);
  assert.equal(write, 256);
});
test("Vector · preserve nested def-use edges, loop slots and selected Agent evidence", async () => {
  const example = readFileSync(new URL("../examples/vector.py", import.meta.url), "utf8");
  const m = await analyze(example);
  assert.equal(m.code.length, 13);
  assert.equal(m.read, 1024);
  assert.equal(m.write, 512);
  assert.deepEqual(m.code[4].inputs, [1, 3, 0]);
  assert.deepEqual(m.code[5].inputs, [4, 0]);
  assert.equal(m.code[7].offset, 256);
  assert.equal(m.stop, 9);
  assert.equal(m.peak, 6);
  assert.equal(m.slots[2], m.slots[1] + 1);
  assert.equal(m.slots[6], m.slots[9]);
  const brief = JSON.parse(
    agentBrief(m.f, { index: m.step, vectorLane: 0, instruction: 4 })
      .split("\x60\x60\x60json\n")[1]
      .split("\n\x60\x60\x60")[0],
  );
  assert.equal(brief.vector.selected, 5);
  assert.equal(brief.vector.instructions[4].op, "vadd");
  assert.equal(brief.vector.requestedUBReadBytes, 1024);
  const p = m.f.source.programs[0];
  p.code[1].inputs = [1];
  assert.throws(() => analyzeTir(m.f), /Invalid Vector instruction/);
  p.code[1].inputs = [];
  m.f.steps[m.step].programs = [123];
  assert.throws(() => analyzeTir(m.f), /program reference/);
});
test("Vector · masks preserve full loads and predicate arithmetic and writes", async () => {
  const m = await analyze(
    body([
      "tail=T.vmi.create_mask(7,size=64)",
      "p=T.access_ptr(a[16], 'r', extent=100)",
      "x=T.vmi.vload(p,8,size=64)",
      "T.vmi.vstore(T.vmi.vadd(x,x,tail),b[0],8,tail)",
    ]),
  );
  assert.equal(m.read, 256);
  assert.equal(m.write, 28);
  assert.equal(m.code[1].offset, 96);
  assert.equal(m.code[3].offset, 32);
  assert.equal(m.active, 7);
  assert.equal(m.lanes, 64);
  assert.ok(m.f.steps[m.step].reads.includes(m.code[3].ub));
  const unknown = await analyze(
    body([mask, "x=T.vmi.vload(a[0],size=64)", "pred=T.vmi.vcmp(x,x,m,'EQ')", "T.vmi.vstore(x,b[0],pred)"]),
  );
  assert.equal(unknown.unknownWrite, 1);
  assert.equal(unknown.code.at(-1).active, -1);
  await assert.rejects(analyze(body(["m=T.vmi.create_mask(65,size=64)"])), /active lane count/);
  await assert.rejects(analyze(body(["x=T.vmi.unknown_op(a[0])"])), /Unsupported VMI/);
});
test("Vector · distinguish repeated gather addresses from scatter index sequences", async () => {
  const m = await analyze(
    body([
      mask,
      "idx=T.vmi.vbrc(T.uint32(8),size=64)",
      "seq=T.vmi.vci(T.uint32(12),size=64)",
      "val=T.vmi.vgather(a[3],idx,m)",
      "T.vmi.vscatter(val,b[4],seq,m)",
    ]),
  );
  assert.deepEqual(
    m.code.slice(-2).map((t) => [t.offset, t.span, t.bytes]),
    [
      [44, 4, 256],
      [64, 256, 256],
    ],
  );
  assert.deepEqual(m.code.at(-1).inputs, [3, 2, 0]);
});
test("Vector · follow mutable register slots, aliases and prior overlapping UB stores", async () => {
  const m = await analyze(
    body([
      mask,
      "r=T.vmi.alloc_local((2,2), T.vmi.vreg(64, 'float32'))",
      "r[0,1]=T.vmi.vload(a[0],size=64)",
      "for i in T.serial(2):",
      "    r[0,1]=T.vmi.vadds(r[0,1],1,m)",
      "T.vmi.vstore(r[0,1],b[0],m)",
      "x=b[1]",
      "q=T.vmi.vbrc(x,size=64)",
      "T.vmi.vstore(q,b[64],m)",
    ]),
  );
  assert.equal(m.code[3].out, "r[0,1]");
  assert.equal(m.deps[3].get(2), "Value");
  assert.equal(m.deps[5].get(4), "UB read");
  assert.ok(!m.deps[7].has(4));
  assert.equal(m.read, 260);
  assert.equal(m.write, 512);
  await assert.rejects(
    analyze(body(["r=T.vmi.alloc_local((1,),T.vmi.vreg(64,'float32'))", "x=r[0]"])),
    /Read before register/,
  );
});
test("Vector · old SIMD and parallel expressions expose detail without changing work", async () => {
  const m = await analyze(
    body([
      "mask=T.simd.update_mask(11,32)",
      "x=T.simd.vld(a[0])",
      "T.simd.vsts(b[0], T.simd.vexp(x,mask), mask)",
    ]),
  );
  assert.equal(m.f.source.programs[0].dialect, "SIMD");
  assert.equal(m.f.steps[m.step].vectorWork[0], 448);
  assert.equal(m.read, 256);
  assert.equal(m.write, 44);
  for (const scope of ["T.SimtVF(threads=64)", "T.SimdVF()"]) {
    const t = await analyze(body(["for i in T.Parallel(128):", "    b[i]=a[i]*2+1"], scope));
    assert.deepEqual(
      t.code.map((t) => t.op),
      ["load", "*", "+", "store"],
    );
    assert.equal(t.read, 512);
    assert.equal(t.write, 512);
  }
});
test("Vector · SIMT ramp and vector locals retain UB addresses and use edges", async () => {
  const m = await analyze(
    body(
      ["r=T.alloc_local((1,), 'float32x2')", "r[0]=a[T.Ramp(1,1,2)]", "b[T.Ramp(5,1,2)]=r[0]"],
      "T.SimtVF(threads=1)",
    ),
  );
  assert.equal(m.read, 8);
  assert.equal(m.write, 8);
  assert.equal(m.code[1].offset, 20);
  assert.equal(m.deps[1].get(0), "Value");
});
