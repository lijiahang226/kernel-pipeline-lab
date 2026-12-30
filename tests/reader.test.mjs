import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker/reader.mjs";

const sha = "a".repeat(40);
const site = "https://sample.github.io";
const base = "https://reader.example/repos/team/project/";
const file = "contents/ops/blend.py?ref=" + sha;
const allow = { limit: async () => ({ success: true }) };
const env = {
  SITE_ORIGIN: site,
  GH_CLIENT_ID: "example",
  GH_CLIENT_SECRET: "fixture",
  REQUESTS: allow,
  UPSTREAM: allow,
};
const ctx = { waitUntil() {} };
function get(path, bindings = env, origin = site, method = "GET") {
  const headers = { Origin: origin, "CF-Connecting-IP": "client" };
  return worker.fetch(new Request(base + path, { headers, method }), bindings, ctx);
}

test("Reader · restrict requests to public GitHub reads and the configured site", async (t) => {
  const remote = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  assert.equal((await get(file, env, "https://other.example")).status, 403);
  assert.equal((await get(file, env, site, "POST")).status, 405);
  assert.equal((await get(file, { ...env, GH_CLIENT_SECRET: "" })).status, 503);
  for (const path of ["issues/1", "pulls/3/files", "pulls/1?extra=yes", "contents/ops/blend.py?ref=main",
    "contents/data.csv?ref=" + sha, "compare/" + sha + "...branch?per_page=1", "commits/main?per_page=100"])
    assert.equal((await get(path)).status, 400);
  const deny = { limit: async () => ({ success: false }) };
  for (const binding of ["REQUESTS", "UPSTREAM"]) {
    const response = await get(file, { ...env, [binding]: deny });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "60");
  }
  assert.equal(remote.mock.calls.length, 0);
});

test("Reader · send app authentication only upstream and return a minimal response", async (t) => {
  const payload = { type: "file", path: "ops/blend.py", encoding: "base64", size: 1, content: "YQ==" };
  const remote = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ...payload, extra: "discard" }, { headers: { "x-ratelimit-remaining": "99", "x-extra": "discard" } }));
  const response = await get(file);
  assert.equal(response.status, 200);
  const [url, options] = remote.mock.calls[0].arguments;
  assert.equal(url, "https://api.github.com/repos/team/project/" + file);
  assert.equal(options.redirect, "manual");
  assert.equal(options.headers.Authorization, "Basic " + btoa("example:fixture"));
  assert.equal(response.headers.get("access-control-allow-origin"), site);
  assert.equal(response.headers.get("x-ratelimit-remaining"), "99");
  assert.equal(response.headers.has("x-extra"), false);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), payload);
});

test("Reader · preserve retry signals without forwarding upstream errors", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ message: "secondary rate limit" }, { status: 403, headers: { "retry-after": "15" } }));
  const response = await get("pulls/1");
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "15");
  assert.deepEqual(await response.json(), {});
});

test("Reader · cache only explicitly public, pinned lists without quota or extra fields", async (t) => {
  const entries = new Map();
  const cache = {
    match: async (key) => entries.get(key)?.clone(),
    put: async (key, value) => entries.set(key, value),
  };
  const old = globalThis.caches;
  globalThis.caches = { default: cache };
  t.after(() => {
    if (old) globalThis.caches = old;
    else delete globalThis.caches;
  });
  const data = {
    sha, head: { sha }, base: { sha }, merge_base_commit: { sha }, changed_files: 1,
    parents: [{ sha }], files: [{ filename: "a.py", status: "added", patch: "+@T.prim_func", extra: "x" }],
  };
  const remote = t.mock.method(globalThis, "fetch", async () =>
    Response.json(data, { headers: { "cache-control": "public, max-age=60", "x-ratelimit-limit": "5000" } }));
  for (const path of ["commits/" + sha + "?per_page=100", "compare/" + sha + "..." + sha + "?per_page=1"]) {
    const first = await get(path);
    const again = await get(path);
    assert.equal(first.headers.get("x-ratelimit-limit"), "5000");
    assert.equal(again.headers.has("x-ratelimit-limit"), false);
    assert.equal((await again.json()).files[0].extra, undefined);
  }
  assert.equal(remote.mock.calls.length, 2);
  for (const path of ["pulls/1", "commits/abcdef1?per_page=100"]) {
    await get(path);
    await get(path);
  }
  assert.equal(remote.mock.calls.length, 6);
});
