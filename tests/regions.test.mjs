import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inspectPython } from "../collector/python.ts";
import { analyzeGrid } from "../collector/source.ts";
import { analyzeTir } from "../viewer/tir.ts";
import { estimate } from "../viewer/estimate.ts";
import { review } from "../viewer/review.ts";
import { coverage, criticalPath, peakDetails } from "../viewer/diagnostics.ts";
import { readReport } from "../viewer/review-compare.ts";

const example = (name) => readFileSync(new URL("../examples/" + name + ".py", import.meta.url), "utf8");
async function run(raw, inputs = {}) {
  const file = inspectPython(raw);
  const f = await analyzeGrid(file, file.kernels[0], "test.py", { chip: "Ascend 950DT", block: 0, inputs });
  return analyzeTir(JSON.parse(JSON.stringify(f)));
}
const copy = (body, size = "(16,)") => `@T.prim_func
def test(X: T.Tensor((16,), "float32"), Y: T.Tensor((16,), "float32")):
    with T.Kernel(1):
        a = T.alloc_shared(${size}, T.float32)
        ${body.join("\n        ")}
`;

test("Half-open byte ranges distinguish disjoint writes, intersecting reads and reuse", async () => {
  const m = await run(
    copy([
      "T.copy(X, a)",
      "T.copy(a[:8], Y[:8])",
      "T.copy(X[8:], a[8:])",
      "T.copy(X[4:12], a[4:12])",
      "T.copy(a,Y)",
    ]),
  );
  assert.deepEqual(
    m.local.map((b) => b.offset),
    [0, 16, 32, 48],
  );
  assert.equal(m.f.source.split, 1);
  assert.ok(!m.dependencies[2].includes(1));
  assert.ok(m.causes[3].get(1).has("Reuse"));
  assert.deepEqual(
    m.incoming[4].map((v) => v.from),
    [0, 3, 3, 2],
  );
  assert.deepEqual(m.peaks, [{ space: "UB", allocated: 64, peak: 64 }]);
  assert.equal(peakDetails(m).buffers.length, 4);
  assert.equal(review(m).base.slots, m.slots);
  const t = estimate(m);
  assert.equal(t.gridPeak, 64);
  assert.ok(Math.abs(criticalPath(t, m).ns - t.plan.end) < 1e-8);
  m.f.buffers.find((b) => b.offset === 16).offset = 7;
  assert.throws(() => analyzeTir(m.f), /partition/);
});
test("Reshape keeps a single allocation through multi-row slices and full reads", async () => {
  const m = await run(
    copy([
      "alias=T.reshape(a, (4,4))",
      "T.copy(X[:8], alias[:, :2])",
      "T.copy(X[8:], alias[:, 2:])",
      "T.copy(a,Y)",
    ]),
  );
  assert.equal(m.local.length, 8);
  assert.equal(m.f.steps[0].writes.length, 4);
  assert.equal(m.peaks[0].allocated, 64);
  assert.equal(m.read, 64);
  assert.equal(m.write, 64);
  assert.equal(m.incoming[2].length, 8);
  await assert.rejects(run(copy(["other=T.reshape(a, (3,4))"])), /same number/);
});
test("Reject a read from an unwritten slice and expose conservative fallback", async () => {
  await assert.rejects(
    run(copy(["T.copy(X[:8],a[8:])", "T.copy(a[:8],Y[:8])"])),
    /Read before definition.*0, 32/,
  );
  const m = await run(
    copy([
      "T.copy(X[:8],a[:8])",
      "T.copy(X[8:],a[8:])",
      "with T.SimtVF(threads=16):",
      "    for i in T.Parallel(16):",
      "        a[i]=a[i]+1",
      "T.copy(a,Y)",
    ]),
  );
  assert.deepEqual(coverage(m, estimate(m)).wholeBufferFallback, ["a"]);
  assert.equal(m.local.length, 1);
  assert.ok(m.causes[1].get(0).has("Data"));
});
test("Stage scopes order logical waves, preserve draining and reject insufficient versions", async () => {
  const raw = example("blend"),
    inputs = { rounds: 4, width: 128 };
  const m = await run(raw, inputs),
    ops = m.f.steps;
  assert.deepEqual(
    ops.map((s) => s.wave),
    [0, 0, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 5],
  );
  assert.deepEqual(coverage(m, estimate(m)).stageOffsets, [0, 1, 2]);
  assert.equal(m.peaks[0].allocated, 3072);
  assert.equal(ops.at(-1).path, "row=3");
  assert.equal(ops.filter((s) => s.kind === "simd").length, 4);
  await assert.rejects(
    run(raw.replace('enable_offset": True', 'enable_offset": False'), inputs),
    /enable_offset/,
  );
  await assert.rejects(run(raw.replaceAll("iteration", "counter"), inputs), /iteration version mode/);
  await assert.rejects(
    run(raw.replace('result: (2, "iteration")', "result: 1").replace("Stage(2)", "Stage(3)"), inputs),
    /storage dependency/,
  );
  const short = await run(raw, { rounds: 1, width: 128 });
  assert.deepEqual(
    short.f.steps.map((s) => s.wave),
    [0, 0, 1, 2],
  );
});
test("Both viewer builds carry the project license and only the synthetic demo", () => {
  const license = readFileSync(new URL("../LICENSE", import.meta.url), "utf8");
  const reference = readReport(
    readFileSync(new URL("../offline.html", import.meta.url)),
    "offline.html",
  ).trace;
  for (const path of ["index.html", "offline.html"]) {
    const bytes = readFileSync(new URL("../" + path, import.meta.url));
    const built = readReport(bytes, path).trace;
    assert.deepEqual(built, reference);
    assert.equal(built.file, "blend.py");
    assert.match(built.origin, /Synthetic/);
    assert.ok(bytes.includes(license));
    assert.doesNotMatch(
      bytes.toString(),
      /github\.com\/[\w.-]+\/[\w.-]+\/(?:pull\/\d+|(?:blob|commit)\/[a-f\d]{40})|sourceMappingURL=/i,
    );
  }
});
test("Bundled sources preserve declared and peak live UB across the two Blend schedules", async () => {
  const bytes = readFileSync(new URL("../index.html", import.meta.url));
  const built = readReport(bytes, "index.html").trace;
  for (const [name, declared, peak] of [
    ["blend_serial", 1536, 1536],
    ["blend", 3072, 2048],
  ]) {
    const analyzed = await run(example(name), { width: 128, rounds: 4 });
    const ub = analyzed.f.buffers.filter((buffer) => buffer.space === "UB");
    assert.equal(
      ub.reduce((bytes, buffer) => bytes + buffer.bytes, 0),
      declared,
    );
    assert.equal(analyzed.peaks[0].peak, peak);
  }
  const m = await run(example("pack"), { rows: 3 });
  assert.equal(m.f.source.split, 1);
  assert.equal(m.peaks[0].peak, 512);
  const serial = await run(example("blend_serial"), { width: 128, rounds: 128 });
  assert.equal(serial.f.steps.length, 512);
  assert.throws(
    () =>
      analyzeTir({ ...built, steps: [{ ...built.steps[0], stage: 1, wave: 0 }, ...built.steps.slice(1)] }),
    /Invalid pipeline stage/,
  );
  await assert.rejects(run(example("blend"), { width: 128, rounds: 129 }), /512/);
});
