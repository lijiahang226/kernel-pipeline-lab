import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { inspectPython } from "../collector/python.ts";
import { ratesFor } from "../viewer/estimate.ts";
import { summarizeBatch } from "../viewer/shape-batch.ts";
import { analyzeDraft, restoreDraft, snapshot } from "../viewer/source-session.ts";
import { encodeShare, decodeShare, linkFor, presetShare } from "../viewer/share.ts";

function source(name, rev) {
  const raw = readFileSync(new URL("../examples/" + name, import.meta.url), "utf8");
  const revision = rev.repeat(40);
  return {
    name,
    file: inspectPython(raw),
    digest: createHash("sha256").update(raw).digest("hex"),
    index: 0,
    revision,
    ref: { repo: "team/kernels", sha: revision, path: "ops/示例/" + name },
  };
}
function draft() {
  return {
    ...source("blend.py", "a"),
    launch: { chip: "Ascend 910B", block: 0, inputs: {} },
    defaults: { width: "128", rounds: "3" },
    edited: ["rounds"],
  };
}
const run = (d, index) =>
  analyzeDraft(
    d,
    () => true,
    () => {},
    index,
  );
const rawLink = (d) => "#kpl=1." + deflateSync(JSON.stringify(d)).toString("base64url");

test("Share · omit edited hardware settings unless explicitly included", async () => {
  const d = draft();
  const { after } = await run(d);
  const payload = snapshot(
    d,
    { view: "Pipeline", index: 0, mode: "Estimate", timing: ratesFor(d.launch.chip) },
    after,
  );
  assert.equal(presetShare(payload), payload);
  payload.state.timing.hbm = 1234;
  payload.state.rates = { cubeGflops: 123, vectorGflops: 456, bandwidthGBs: 78 };
  const safe = await decodeShare(await encodeShare(presetShare(payload)));
  assert.equal(safe.state.timing, undefined);
  assert.equal(safe.state.rates, undefined);
  assert.equal(safe.chip, payload.chip);
  assert.deepEqual(safe.values, payload.values);
  const full = await decodeShare(await encodeShare(payload));
  assert.deepEqual(full.state.timing, payload.state.timing);
  assert.deepEqual(full.state.rates, payload.state.rates);
});

test("Share · migrate pinned examples from the old project without changing forks or pins", async () => {
  const d = draft();
  const { after } = await run(d);
  const payload = snapshot(d, { view: "Pipeline", mode: "Estimate", index: 0 }, after);
  const source = payload.sources[0];
  source.repo = "lijiahang226/kernel-pipeline-lab";
  const replay = await decodeShare(rawLink(payload));
  assert.deepEqual(replay.sources[0], { ...source, repo: "lijiahang226/kerneltempo" });
  source.repo = "team/kernel-pipeline-lab";
  assert.deepEqual((await decodeShare(rawLink(payload))).sources, payload.sources);
});

test("Share · replay the pinned kernel without source text, local paths or stale URL parameters", async () => {
  const d = draft();
  const { after } = await run(d);
  const state = { view: "Pipeline", mode: "Estimate", index: 3 };
  const payload = snapshot(d, state, after);
  const code = await encodeShare(payload);
  const link = linkFor("https://lab.example/sub/?url=old#old", code);
  assert.equal(link, "https://lab.example/sub/" + code);
  assert.equal(linkFor("file:///viewer/index.html", code), undefined);
  const decoded = await decodeShare(new URL(link).hash);
  assert(!JSON.stringify(decoded).includes("prim_func"));
  assert.equal(decoded.sources[0].path, d.ref.path);
  assert.equal(decoded.state.mode, "Estimate");
  const result = await run(restoreDraft([d], decoded));
  assert.deepEqual(result.after, after);
  assert.throws(() => restoreDraft([{ ...d, digest: "f".repeat(64) }], decoded), /no longer matches/);
  assert.equal(snapshot({ ...d, ref: undefined }, state, after), undefined);
  assert.equal(snapshot(d, state, after, after), undefined);
});

test("Share · swapped sources, a failed row, active Vector instruction and model settings survive a round trip", async () => {
  const d = {
    ...draft(),
    launch: { chip: "Ascend 950PR (28C)", block: 0, inputs: {} },
    other: source("blend_serial.py", "b"),
    swap: true,
    sheet: { columns: ["rounds"], rows: [[""], ["129"], ["12"]] },
  };
  const { after, before, batch } = await run(d, 2);
  const state = {
    view: "Compare",
    index: 0,
    timing: ratesFor(d.launch.chip, { issue: 85 }),
    rates: { cubeGflops: 13500, vectorGflops: 411, bandwidthGBs: 25, vectorFlops: 128 },
    compare: { side: "Before", index: 2, sha256: before.sha256, vectorLane: 0, instruction: 1 },
    compareCritical: true,
    compareZoom: 4,
  };
  const payload = snapshot(d, state, after, before, batch);
  const data = await decodeShare(await encodeShare(payload));
  assert.deepEqual(data.state.compare, state.compare);
  assert.deepEqual(data.state.rates, state.rates);
  assert.equal(data.chip, "Ascend 950PR (28C)");
  assert.equal(data.state.timing.hbm, 1400);
  assert.equal(data.sources[1].sha, before.revision);
  const replay = await run(restoreDraft([d, d.other], data), data.row);
  assert.equal(replay.batch.index, 2);
  assert("error" in replay.batch.rows[1]);
  assert.deepEqual(summarizeBatch(replay.batch, data.state.timing), summarizeBatch(batch, state.timing));
  assert.equal(
    snapshot({ ...d, other: { ...d.other, ref: undefined } }, state, after, before, batch),
    undefined,
  );
  await assert.rejects(run(restoreDraft([d, d.other], data), 1), /selected shape/);
});

test("Share · reject partial, unsupported, oversized and inconsistent links before fetching", async () => {
  const d = draft(),
    { after } = await run(d);
  const valid = snapshot(d, { view: "Dataflow", index: 0 }, after);
  for (const bad of [
    { block: -1 },
    { row: 1 },
    { chip: "other" },
    { values: { width: [] } },
    { state: { view: "Compare", index: 0 } },
    { state: { view: "Pipeline", index: 0, timing: { issue: -20 } } },
    { state: { view: "Performance", index: 0, rates: { bandwidthGBs: -5 } } },
  ])
    await assert.rejects(decodeShare(rawLink({ ...valid, ...bad })), /invalid/);
  for (const bad of [{ repo: "org/../other" }, { path: "../file.py" }, { sha: "main" }])
    await assert.rejects(
      decodeShare(rawLink({ ...valid, sources: [{ ...valid.sources[0], ...bad }] })),
      /invalid/,
    );
  await assert.rejects(decodeShare("#kpl=2.abc"), /different viewer/);
  await assert.rejects(decodeShare((await encodeShare(valid)).slice(0, -8)), /invalid/);
  const tooLarge = { ...valid, values: { width: "1".repeat(70000) } };
  await assert.rejects(decodeShare(rawLink(tooLarge)), /invalid/);
  await assert.rejects(encodeShare(tooLarge), /offline HTML/);
});

test("Share · only the web build has a network entry and the offline shell is captured first", () => {
  const read = (name) => readFileSync(new URL("../" + name, import.meta.url), "utf8");
  const web = read("index.html"),
    offline = read("offline.html");
  assert.match(web, /connect-src (?:https:\/\/kerneltempo-public\.[\w-]+\.workers\.dev )?https:\/\/api\.github\.com;/);
  assert(web.indexOf("document.documentElement.outerHTML") < web.indexOf('id="start"'));
  assert.match(web, /id="pr-link"/);
  assert.doesNotMatch(offline, /id="start"|connect-src https:|api\.github\.com\/repos\/|workers\.dev|#kpl=/);
});
