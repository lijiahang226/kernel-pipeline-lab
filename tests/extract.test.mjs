import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { analyze } from "../viewer/flow.ts";

import sample from "../examples/split-tone.json" with { type: "json" };
import { inspectPython } from "../collector/python.ts";
import { analyzeGrid } from "../collector/source.ts";

test("split tone · regenerate the example from both inputs and check source coverage", async () => {
  const example = fileURLToPath(new URL("../examples/split_tone.py", import.meta.url));
  const tool = fileURLToPath(new URL("../collector/cli.mjs", import.meta.url));
  const root = fileURLToPath(new URL("../", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "lab-example-"));
  try {
    const out = join(dir, "flow.json");
    const result = spawnSync(
      process.execPath,
      [
        tool,
        "extract",
        example,
        "--generated",
        join(root, "examples", "split_tone.asc"),
        "--origin",
        "Synthetic split tone",
        "--out",
        out,
      ],
      { encoding: "utf8", cwd: root },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), sample);
    const file = inspectPython(readFileSync(example, "utf8"));
    const source = await analyzeGrid(file, file.kernels[0], sample.file, {
      chip: "Ascend 950DT",
      block: 0,
      inputs: {},
    });
    assert.equal(source.steps.length, analyze(sample).ops.length);
    assert.equal(source.blocks, sample.tasks);
    assert.equal(source.source.programs.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const source = `
raise RuntimeError("The parser must not execute this module")
WIDTH = 64
@T.prim_func
def brighten(pixels, output):
    with T.Kernel(2):
        tile = T.alloc_shared((2, WIDTH), "float32")
        for i in T.serial(4):
            slot = i % 2
            T.copy(pixels[i, :], tile[slot, :])
            with T.SimdVF():
                v = T.simd.vld(tile[slot, 0])
                T.simd.vsts(tile[slot, 0], v)
            T.copy(tile[slot, :], output[i, :])
`;
const addr = "(((__ubuf__ float*)buf_dyn_shmem)[((i & 1) * 64)])";
const generated = `
__simd_vf__ inline void brighten_kernel_simd_vf_0(__ubuf__ uint8_t* buf_dyn_shmem, int i) {
  auto v = simd_inst::vlds_norm<float>(&${addr}, 0);
  simd_inst::vsts_norm(v, &${addr}, 0, mask);
}
extern "C" __global__ __vector__ void brighten_kernel() {
  for (int32_t s = 0; s < 2; ++s) {
    asc_sync_notify(PIPE_MTE3, PIPE_MTE2, static_cast<event_t>(s));
  }
  for (int32_t i = 0; i < 4; ++i) {
    asc_sync_wait(PIPE_MTE3, PIPE_MTE2, static_cast<event_t>((i & 1)));
    asc_copy_gm2ub_align(&${addr}, &pixels[i], 1, 256, 0, 0, 0, 0, 256, 256);
    asc_sync_notify(PIPE_MTE2, PIPE_V, static_cast<event_t>(0));
    asc_sync_wait(PIPE_MTE2, PIPE_V, static_cast<event_t>(0));
    brighten_kernel_simd_vf_0(buf_dyn_shmem, i);
    asc_sync_notify(PIPE_V, PIPE_MTE3, static_cast<event_t>(0));
    asc_sync_wait(PIPE_V, PIPE_MTE3, static_cast<event_t>(0));
    asc_copy_ub2gm_align(&output[i], &${addr}, 1, 256, 0, 256, 256);
    asc_sync_notify(PIPE_MTE3, PIPE_MTE2, static_cast<event_t>((i & 1)));
  }
  for (int32_t t = 0; t < 2; ++t) {
    asc_sync_wait(PIPE_MTE3, PIPE_MTE2, static_cast<event_t>(t));
  }
}
`;
function extract(t, py = source, c = generated, options = [], out = "result.json") {
  const dir = mkdtempSync(join(tmpdir(), "kpl-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "code.py"), py);
  writeFileSync(join(dir, "tl_kernel.asc"), c);
  const tool = fileURLToPath(new URL("../collector/cli.mjs", import.meta.url));
  const r = spawnSync(
    process.execPath,
    [tool, "extract", "code.py", "--generated", "tl_kernel.asc", ...options, "--out", out],
    { cwd: dir, encoding: "utf8", timeout: 25000 },
  );
  assert.ifError(r.error);
  const path = join(dir, out);
  if (r.status !== 0) {
    assert.equal(existsSync(path), false);
    assert.match(r.stderr, /F07/);
    return r.stderr;
  }
  const data = readFileSync(path, "utf8");
  return out.endsWith(".json") ? JSON.parse(data) : data;
}
test("Static extraction joins source and generated lines without importing the module", (t) => {
  const f = extract(t);
  const m = analyze(f);
  assert.deepEqual(
    f.steps.map((s) => s.python),
    [10, 11, 14],
  );
  assert.deepEqual(
    f.guards.map((g) => g.kind),
    ["reuse", "ready", "ready", "drain"],
  );
  assert.equal(m.input, 1024);
  assert.equal(m.output, 1024);
  assert.equal(m.ubEnd, 512);
  assert.deepEqual(
    m.lives.map((l) => l.slot),
    [0, 1, 0, 1],
  );
  assert.equal(m.lives[0].next.row, 2);
  assert.equal(m.lives[0].readers.length, 2);
  assert.equal(m.lives[0].free, m.ops[2].end);
  assert(m.ops[2].start >= m.ops[1].end);
  assert.equal(m.links[1].a.pipe, "VECTOR");
  assert.deepEqual(m.ops[1].step.updates, ["tile"]);
  for (const edit of [
    (v) => (v.steps[1].updates = ["unowned"]),
    (v) => (v.buffers[0].slots = 0),
    (v) => (v.guards[0].protects = ["missing"]),
  ]) {
    const variant = structuredClone(f);
    edit(variant);
    assert.throws(() => analyze(variant));
  }
});
test("Extraction rejects stale binaries, slot strides, invalid synchronization and unresolved branches", (t) => {
  for (const [a, b] of [
    ["brighten_kernel()", "wrong_kernel()"],
    ["1, 256", "1, 127"],
    ["s < 2", "s < 1"],
    ["* 64", "* 37"],
    ["i < 4", "i < 3"],
  ]) {
    assert.match(extract(t, source, generated.replaceAll(a, b)), /F07/);
  }
  const conditional = source.replace(
    /        for i[\s\S]+/,
    (body) => "        if live:\n" + body.replace(/^ +/gm, (indent) => "    " + indent),
  );
  assert.match(extract(t, conditional), /Unresolved branch/);
  assert.equal(extract(t, conditional, generated, ["--active"]).extraction.conditions.length, 1);
});
test("HTML reports escape labels and omit input source text", (t) => {
  const html = extract(t, source, generated, ["--origin", "</script><img src=x>"], "report.html");
  assert.match(html, /brighten_kernel/);
  assert(!html.includes("</script><img src=x>"));
  assert(!html.includes("The parser must not execute"));
});
