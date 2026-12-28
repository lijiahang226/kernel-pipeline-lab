import { reviewInput } from "../viewer/review.ts";
import { compareReview } from "../viewer/review-compare.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { analyzeTir } from "../viewer/tir.ts";

function graph() {
  const nodes = [{ type: "None" }];
  const add = (type, data) => nodes.push({ type, data }) - 1;
  const str = (v) => add("ffi.String", v),
    arr = (v) => add("ffi.Array", v),
    int = (value) => add("ir.IntImm", { value });
  const zero = int(0),
    one = int(1),
    n = int(16),
    empty = add("ffi.Map", []);
  const call = (op, args, annotations = empty) =>
    add("tirx.Call", { op: add("ir.Op", op), args: arr(args), annotations });
  const evalOp = (value) => add("tirx.Evaluate", { value, span: 0 });
  function buffer(scope, name, rows = n) {
    const type_annotation = add("ir.PointerType", { storage_scope: str(scope) });
    const data = add("tirx.Var", { type_annotation });
    return add("tirx.Buffer", { data, name: str(name), shape: arr([rows, n]), dtype: "float32" });
  }
  const gm = buffer("global", "X"),
    u = buffer("shared.dyn", "temp", int(8)),
    v = buffer("shared.dyn", "temp", int(8));
  const l = buffer("shared.l1", "L"),
    a = buffer("shared.l0a", "A"),
    b = buffer("shared.l0b", "B"),
    c = buffer("shared.l0c", "C");
  const load = (buffer) => add("tirx.BufferLoad", { buffer, indices: arr([zero, zero]) });
  const region = (id) => call("tl.region", [load(id), one, ...nodes[nodes[id].data.shape].data]);
  const dual = add("ffi.Map", [str("dual_dst_ctl"), one]);
  const copy = (x, y, both = false) =>
    evalOp(call("tl.tileop.ascend_copy", [region(x), region(y)], both ? dual : empty));
  const gemm = (init) =>
    evalOp(
      call("tl.tileop.gemm", [
        region(a),
        region(b),
        region(c),
        zero,
        zero,
        n,
        n,
        n,
        zero,
        init,
        zero,
        zero,
        zero,
      ]),
    );
  const ptr = (id, mask) => call("tl.access_ptr", [load(id), int(128), int(mask)]);
  const simd = add("tirx.SBlock", {
    name_hint: str("SIMD_VF"),
    span: 0,
    body: evalOp(call("tl.simd.vsts", [ptr(v, 2), call("tl.simd.vld", [ptr(u, 1)])])),
  });
  let body = add("tirx.SeqStmt", {
    seq: arr([
      copy(gm, u, true),
      simd,
      copy(v, l, true),
      copy(l, a),
      copy(l, b),
      gemm(one),
      gemm(zero),
      copy(c, u, true),
    ]),
  });
  for (const tag of ["cthread", "blockIdx.x"]) {
    const thread_binding = add("tirx.IterVar", { thread_tag: str(tag) });
    const extent = tag === "cthread" ? int(2) : add("tirx.Var", { name: str("blocks") });
    body = add("tirx.For", { min: zero, extent, loop_var: add("tirx.Var", {}), thread_binding, body });
  }
  const attrs = add("ir.DictAttrs", { __dict__: add("ffi.Map", [str("global_symbol"), str("dot")]) });
  return { nodes, root_index: add("tirx.PrimFunc", { attrs, body }) };
}
const generated = `__global__ __mix__(1, 2) void dot_kernel() {
 if ASC_IS_AIC {
 asc_mmad(c, a, b, 16, 16, 16, 3, 1, 0, (bool)1);
 asc_mmad(c, a, b, 16, 16, 16, 3, 1, 0, (bool)0);
 asc_sync_intra_arrive(PIPE_FIX, 2);
 }
 if ASC_IS_AIV {
 asc_sync_intra_wait(PIPE_V, 2);
 }
}`;
function extract(overrides = {}) {
  const run = spawnSync(
    process.platform === "win32" ? "python" : "python3",
    ["-I", "-B", fileURLToPath(new URL("../collector/tir.py", import.meta.url))],
    {
      encoding: "utf8",
      input: JSON.stringify({
        graph: JSON.stringify(graph()),
        inputs: '{"blocks":2}',
        block: 1,
        generated,
        ...overrides,
      }),
    },
  );
  if (run.status !== 0) throw Error(run.error?.message || run.stderr);
  const hash = "a".repeat(64);
  return {
    ...JSON.parse(run.stdout),
    format: "kernel-pipeline/tir-0.1",
    origin: "Synthetic",
    file: "dot.json",
    sha256: hash,
    generated: hash,
    inputs: hash,
  };
}
test("Mixed TIR · parse both vector slices, retain storage identity and accumulator versions", () => {
  const f = extract(),
    m = analyzeTir(f);
  assert.equal(m.local.filter((b) => b.name === "temp").length, 2);
  assert.equal(m.read, 1024);
  assert.deepEqual(f.steps[1].vectors, [0, 1]);
  assert.deepEqual(
    f.steps.filter((t) => t.bridge).map((t) => t.bridge),
    ["Vector → Cube", "Cube → Vector"],
  );
  assert.deepEqual(
    f.steps.slice(5, 7).map((s) => s.mmad),
    [[3], [4]],
  );
  assert.deepEqual(
    f.sites.map((s) => s.role),
    ["Cube", "Vector"],
  );
  assert.equal(m.issues[4], m.issues[3] + 1);
  assert.deepEqual(m.outgoing[5][0].readers, [6]);
  assert.equal(m.outgoing[5][0].next, 6);
  assert.deepEqual(m.outgoing[6][0].readers, [7]);
  assert.equal(m.peaks.find((p) => p.space === "L0C").peak, 1024);
  assert.ok(m.dependencies[7].includes(1));
});
test("Mixed TIR · reject unknown operations, unresolved inputs, invalid block and wrong build", () => {
  assert.throws(() => extract({ block: 2 }), /outside launch/);
  assert.throws(() => extract({ inputs: "{}" }), /Missing launch input blocks/);
  assert.throws(() => extract({ inputs: '{"blocks":2,"blocks":3}' }), /Duplicate JSON key/);
  assert.throws(
    () => extract({ graph: JSON.stringify(graph()).replace("tl.tileop.gemm", "unsupported") }),
    /Unsupported operation/,
  );
  assert.throws(() => extract({ generated: generated.replace("dot_kernel", "old_kernel") }), /name or AIV/);
  assert.throws(() => extract({ generated: generated.replace("(bool)0", "(bool)1") }), /No generated MMAD/);
  assert.throws(
    () => extract({ generated: generated.replace("PIPE_FIX, 2", "PIPE_FIX, id") }),
    /Dynamic synchronization/,
  );
});
test("Mixed TIR · reject missing writes, invalid lanes and mixed captures", () => {
  const f = extract();
  assert.throws(() => analyzeTir({ ...f, steps: f.steps.slice(1) }), /Read before definition/);
  const copy = structuredClone(f);
  copy.steps[2].role = "Cube";
  assert.throws(() => analyzeTir(copy), /Invalid DMA/);
  const activity = {
    format: "kernel-pipeline/pipe-0.1",
    kernel: "dot_kernel",
    durationPs: 50,
    unit: "ps",
    sourceSha256: f.sha256,
    infoSha256: f.sha256,
    records: [
      { core: "core0.cubecore", pipe: "CUBE", begin: 1, end: 20 },
      { core: "core0.veccore0", pipe: "VECTOR", begin: 5, end: 15 },
      { core: "core0.veccore1", pipe: "VECTOR", begin: 6, end: 12 },
    ],
  };
  assert.equal(analyzeTir({ ...f, activity }).f.activity.records.length, 3);
  assert.throws(() => analyzeTir({ ...f, activity: { ...activity, kernel: "old" } }), /PipeTimeline/);
  assert.throws(() => analyzeTir({ ...f, activity: { ...activity, durationPs: 10 } }), /P02/);
});
test("Mixed review · distinguish an unread copy from a partial output and an in-place update", () => {
  const f = extract(),
    r = reviewInput(f);
  assert.ok(r.checks.some((c) => c.title.includes("no visible reader")));
  assert.ok(!r.trials.some((t) => t.space === "L0C"));
  const [load, simd] = f.steps;
  f.steps.push(
    { ...simd, node: 960 },
    {
      kind: "copy",
      node: 961,
      path: "Block",
      title: "Store X",
      pipe: "MTE3",
      role: "Vector",
      bytes: 512,
      reads: simd.writes,
      writes: load.reads,
      region: f.inputs,
    },
  );
  const report = reviewInput(f);
  const tail = report.checks.find((c) => c.title.includes("Partial write"));
  assert.match(tail.detail, /50.0%/);
  assert.deepEqual(
    tail.links.map((d) => d.op),
    [7, 8, 9],
  );
  assert.ok(!report.checks.some((c) => c.title.includes("no visible reader")));
  assert.throws(() => compareReview(f, report, { ...f, block: 0 }), /Q03.*block/);
  assert.throws(() => compareReview(f, report, { ...f, inputs: "f".repeat(64) }), /Q03.*launch/);
  f.steps.at(-1).bytes = 1024;
  assert.ok(!reviewInput(f).checks.some((c) => c.title.includes("Partial write")));
});
