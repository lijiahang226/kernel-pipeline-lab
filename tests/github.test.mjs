import test from "node:test";
import assert from "node:assert/strict";
import {
  parseLink,
  parseBlob,
  candidates,
  inspectLink,
  fetchSource,
  fetchHelpers,
  cachedPull,
} from "../viewer/github.ts";

const repo = "org/project",
  root = "https://github.com/" + repo;
const head = "a".repeat(40),
  base = "b".repeat(40),
  ancestor = "c".repeat(40);

test("GitHub · bound sibling reads to the selected directory and revision on each side", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const tail = url.split("/contents/")[1];
    calls.push(tail);
    const path = tail.split("?")[0];
    if (path.endsWith("absent.py")) return new Response("", { status: 404 });
    return Response.json({ type: "file", path, encoding: "base64", content: "YQ==", size: 1 });
  });
  const ref = { repo, sha: base, path: "examples/pair.py" };
  const names = ["pair.py", "absent.py", "../other.py", "x/y.py", "dims.py", "dims.py"];
  const signal = new AbortController().signal;
  for (const sha of [base, head]) {
    assert.deepEqual(await fetchHelpers({ ...ref, sha }, names, signal), [{ name: "dims.py", raw: "a" }]);
  }
  assert.deepEqual(
    calls,
    [base, head].flatMap((sha) => ["examples/absent.py?ref=" + sha, "examples/dims.py?ref=" + sha]),
  );
  const many = Array.from({ length: 10 }, (_, i) => "part" + i + ".py");
  assert.equal((await fetchHelpers(ref, many, signal)).length, 8);
  await assert.rejects(fetchHelpers(ref, names, AbortSignal.abort()), /abort/i);
});

test("GitHub · resolve only public PR and commit forms and pinned Python links", () => {
  assert.deepEqual(parseLink(root + "/pull/23/files?diff=split#diff"), { repo, kind: "pull", id: "23" });
  assert.deepEqual(parseLink(root + "/pull/23/commits/" + head), { repo, kind: "commit", id: head });
  assert.equal(parseLink(root + "/commit/abcdef9").id, "abcdef9");
  assert.deepEqual(parseBlob(root + "/blob/" + base + "/ops/a%20b.py#L4"), {
    repo,
    sha: base,
    path: "ops/a b.py",
  });
  for (const url of [
    "https://example.com/o/r/pull/42",
    root + "/issues/23",
    root + "/commit/main",
    root + "/pull/0",
  ])
    assert.throws(() => parseLink(url));
  for (const path of ["main/file.py", base + "/test.txt", base + "/dir/%2e%2e%2fother.py"])
    assert.throws(() => parseBlob(root + "/blob/" + path));
});

test("GitHub · rank changed kernels and retain the correct path on each side", () => {
  const list = candidates(repo, base, head, [
    { filename: "tests/test_foo.py", status: "modified", patch: "+@T.prim_func" },
    { filename: "docs/demo.md", status: "added" },
    {
      filename: "tilelang/new.py",
      status: "renamed",
      previous_filename: "ops/old.py",
      patch: "+with T.Kernel(1):",
    },
    { filename: "added.py", status: "added" },
    { filename: "removed.py", status: "removed" },
  ]);
  assert.equal(list.length, 4);
  assert.deepEqual(list[0].before, { repo, sha: base, path: "ops/old.py" });
  assert.deepEqual(list[0].after, { repo, sha: head, path: "tilelang/new.py" });
  assert.deepEqual(
    list.map((f) => f.likely),
    [true, true, false, false],
  );
  assert.equal(list[1].before.path, "tests/test_foo.py");
  assert.equal(list.find((x) => x.path === "added.py").before, undefined);
  assert.equal(list.find((x) => x.path === "removed.py").after, undefined);
});

test("GitHub · show a concrete diff marker and keep ordinary Python files available", () => {
  const files = candidates(repo, base, head, [
    {
      filename: "ops/alpha.py",
      status: "added",
      patch: "+@tilelang.jit(\n+    @T.prim_func\n+    with T.MixedKernel(blocks) as (cid, sid):",
    },
    {
      filename: "ops/beta.py",
      status: "modified",
      patch: "@@ -10 +10 @@\n     with T.Kernel(blocks) as bid:",
    },
    { filename: "ops/delta.py", status: "removed", patch: "-    @T.prim_func" },
    { filename: "ops/gamma.py", status: "renamed", previous_filename: "ops/d.py", patch: "+@tilelang.jit" },
    { filename: "tilelang/config.py", status: "modified" },
    {
      filename: "tests/test_api.py",
      status: "added",
      patch: "+from tilelang.jit import JITImpl\n+# with T.Kernel(n)\n+message = 'prim_func'",
    },
    { filename: "ops/wrapper.py", status: "modified", patch: "-@T.prim_func\n+from .core import impl" },
  ]);
  assert.equal(files.length, 7);
  assert.deepEqual(
    files.filter((f) => f.likely).map((f) => [f.path, f.evidence]),
    [
      ["ops/alpha.py", "T.MixedKernel"],
      ["ops/beta.py", "T.Kernel"],
      ["ops/delta.py", "@T.prim_func"],
      ["ops/gamma.py", "@tilelang.jit"],
    ],
  );
  for (const f of files.filter((f) => !f.likely)) assert.equal(f.evidence, undefined);
});

test("GitHub · PR freezes both tips, uses the merge base, and reads only the selected source", async (t) => {
  const requests = [];
  const responses = [
    { head: { sha: head }, base: { sha: base }, changed_files: 2 },
    { merge_base_commit: { sha: ancestor }, files: [{ filename: "a b.py", status: "modified" }] },
    { type: "file", path: "a b.py", encoding: "base64", content: "YQ==", size: 1 },
  ];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    requests.push(url);
    assert.equal(opts.credentials, "omit");
    assert.equal(opts.referrerPolicy, "no-referrer");
    assert.equal(opts.redirect, "error");
    return Response.json(responses.shift());
  });
  const { signal } = new AbortController();
  const data = await inspectLink(root + "/pull/123", signal);
  assert(data.limited);
  assert.equal(data.choices[0].before.sha, ancestor);
  assert.equal(requests.length, 2);
  const file = await fetchSource(data.choices[0].before, signal);
  assert.equal(await file.text(), "a");
  assert.deepEqual(
    requests,
    ["pulls/123", "compare/" + base + "..." + head + "?per_page=1", "contents/a%20b.py?ref=" + ancestor].map(
      (p) => "https://api.github.com/repos/" + repo + "/" + p,
    ),
  );
});

test("GitHub · root and merge commits, pinned listing reuse and cancellation", async (t) => {
  const { signal } = new AbortController();
  const commit = { sha: head, files: [{ filename: "op.py", status: "modified" }] };
  const responses = [
    { ...commit, parents: [] },
    { ...commit, sha: base, parents: [{ sha: head }, { sha: ancestor }] },
  ];
  t.mock.method(globalThis, "fetch", async () =>
    responses.length ? Response.json(responses.shift()) : new Response("", { status: 429 }),
  );
  assert.equal((await inspectLink(root + "/commit/" + head, signal)).choices[0].before, undefined);
  assert.equal((await inspectLink(root + "/commit/" + head, signal)).choices[0].before, undefined);
  await assert.rejects(inspectLink(root + "/commit/" + head, AbortSignal.abort()), /abort/i);
  const merge = await inspectLink(root + "/commit/" + base, signal);
  assert.equal(merge.subtitle, "First parent");
  assert.equal(merge.choices[0].before.sha, head);
  await assert.rejects(inspectLink(root + "/pull/23", signal), /temporarily limiting/);
});

test("GitHub · recheck PR tips, reuse immutable data and load changed sources", async (t) => {
  const endpoints = [];
  let tip = head, target = base;
  t.mock.method(globalThis, "fetch", async (url) => {
    const endpoint = url.split("/")[6];
    endpoints.push(endpoint);
    if (endpoint === "pulls")
      return Response.json({ head: { sha: tip }, base: { sha: target }, changed_files: 1 });
    if (endpoint === "compare")
      return Response.json({ merge_base_commit: { sha: target }, files: [{ filename: "m.py", status: "modified" }] });
    assert.equal(endpoint, "contents");
    return Response.json({ type: "file", path: "m.py", encoding: "base64", content: "YQ==", size: 1 });
  });
  const { signal } = new AbortController();
  async function open() {
    const pair = (await inspectLink(root + "/pull/42", signal)).choices[0];
    return Promise.all([fetchSource(pair.before, signal), fetchSource(pair.after, signal)]);
  }
  assert.equal(cachedPull(root + "/pull/42"), undefined);
  const first = await open();
  assert.equal(cachedPull(root + "/pull/42/files").choices.length, 1);
  assert.equal(cachedPull(root + "/pull/4"), undefined);
  assert.equal(cachedPull(root + "/pull/123"), undefined);
  assert.deepEqual(endpoints.splice(0), ["pulls", "compare", "contents", "contents"]);
  assert.equal((await open())[1], first[1]);
  assert.deepEqual(endpoints.splice(0), ["pulls"]);
  tip = "d".repeat(40);
  assert.notEqual((await open())[1], first[1]);
  assert.equal(cachedPull(root + "/pull/42").head, tip);
  assert.deepEqual(endpoints.splice(0), ["pulls", "compare", "contents"]);
  target = ancestor;
  assert.notEqual((await open())[0], first[0]);
  assert.deepEqual(endpoints, ["pulls", "compare", "contents"]);
});

test("GitHub · distinguish exhausted quota, temporary throttling and forbidden access", async (t) => {
  const reset = Math.floor(Date.now() / 1000) + 1200;
  const usage = [];
  const headers = { "x-ratelimit-limit": "60", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) };
  const responses = [
    new Response("", { status: 403, headers }),
    new Response("", { status: 429, headers: { "retry-after": "30" } }),
    Response.json({ message: "secondary rate limit" }, { status: 403 }),
    new Response("", { status: 403 }),
  ];
  t.mock.method(globalThis, "fetch", async () => responses.shift());
  const query = () => inspectLink(root + "/pull/87", new AbortController().signal, (...info) => usage.push(info));
  await assert.rejects(query(), /anonymous quota used up.*Retry at .*local time/);
  assert.deepEqual(usage, [[0, 60, reset * 1000]]);
  await assert.rejects(query(), /temporarily limiting.*Retry at .*local time/);
  await assert.rejects(query(), /temporarily limiting.*Retry later/);
  await assert.rejects(query(), /denied access \(403\)/);
});
