const api = "https://api.github.com";
const rateHeaders = ["x-ratelimit-remaining", "x-ratelimit-limit", "x-ratelimit-reset", "retry-after"];

function route(url) {
  const match = /^\/repos\/([\w-]{1,39})\/([\w.-]{1,100})\/(pulls|compare|commits|contents)\/(.+)$/.exec(url.pathname);
  if (!match || url.href.length > 8192) return;
  const [, owner, repo, kind, value] = match;
  if (repo === "." || repo === "..") return;
  let path = value;
  if (kind === "contents") {
    if (!/^\?ref=[a-f\d]{40}$/i.test(url.search)) return;
    const parts = value.split("/").map((s) => decodeURIComponent(s));
    if (parts.some((s) => !s || s === "." || s === ".." || /[\/\\\x00-\x1f]/.test(s))) return;
    if (!/\.py$/i.test(parts.at(-1))) return;
    path = parts.map(encodeURIComponent).join("/");
  } else if (kind === "pulls") {
    if (!/^[1-9]\d{0,9}$/.test(value) || url.search) return;
  } else if (kind === "compare") {
    if (!/^[a-f\d]{40}\.\.\.[a-f\d]{40}$/i.test(value) || url.search !== "?per_page=1") return;
  } else if (!/^[a-f\d]{7,40}$/i.test(value) || url.search !== "?per_page=100") return;
  return {
    path: "/repos/" + owner + "/" + repo + "/" + kind + "/" + path + url.search,
    kind,
    pinned: kind === "compare" || (kind === "commits" && value.length === 40),
  };
}

function select(kind, data) {
  if (kind === "contents") {
    const { type, path, encoding, content, size } = data;
    if (type !== "file" || encoding !== "base64" || typeof content !== "string" || size > 1048576) return;
    return { type, path, encoding, content, size };
  }
  if (kind === "pulls")
    return { head: { sha: data.head.sha }, base: { sha: data.base.sha }, changed_files: data.changed_files };
  const files = data.files.map(({ filename, previous_filename, status, patch }) => ({
    filename, previous_filename, status, patch,
  }));
  if (kind === "compare") return { merge_base_commit: { sha: data.merge_base_commit.sha }, files };
  return { sha: data.sha, parents: data.parents.map(({ sha }) => ({ sha })), files };
}

function reply(status, env, data, rate) {
  const headers = new Headers({
    "Access-Control-Allow-Origin": env.SITE_ORIGIN,
    "Access-Control-Expose-Headers": rateHeaders.join(", "),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    Vary: "Origin",
  });
  for (const name of rateHeaders) {
    const value = rate?.get(name);
    if (value && /^\d{1,13}$/.test(value)) headers.set(name, value);
  }
  return Response.json(data ?? {}, { status, headers });
}

function throttle(env) {
  return reply(429, env, {}, new Headers({ "retry-after": "60" }));
}

async function read(request, env, ctx, target) {
  const { GH_CLIENT_ID, GH_CLIENT_SECRET } = env;
  if (!GH_CLIENT_ID || !GH_CLIENT_SECRET || !env.REQUESTS || !env.UPSTREAM) return reply(503, env);
  const ip = request.headers.get("CF-Connecting-IP");
  if (!ip || !(await env.REQUESTS.limit({ key: ip })).success) return throttle(env);

  // Cache only pinned public change lists. Never replay old quota headers or cache source files.
  const cache = target.pinned ? caches.default : undefined;
  const key = new URL("/v1" + target.path, request.url).href;
  const hit = await cache?.match(key);
  if (hit) return reply(200, env, await hit.json());
  if (!(await env.UPSTREAM.limit({ key: "github" })).success) return throttle(env);

  const response = await fetch(api + target.path, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "KernelTempo-Public-Reader",
      Authorization: "Basic " + btoa(GH_CLIENT_ID + ":" + GH_CLIENT_SECRET),
    },
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    const status = [403, 404, 429].includes(response.status) ? response.status : 502;
    const limited = status === 403 && /rate limit/i.test((await response.json().catch(() => null))?.message ?? "");
    return reply(limited ? 429 : status, env, {}, response.headers);
  }
  const data = select(target.kind, await response.json());
  if (!data) return reply(413, env, {}, response.headers);
  const policy = response.headers.get("cache-control") ?? "";
  if (cache && /\bpublic\b/i.test(policy) && !/private|no-store|no-cache/i.test(policy)) {
    const ttl = Math.min(300, Number(policy.match(/\bmax-age=(\d+)/i)?.[1] ?? 0));
    if (ttl > 0) {
      const entry = Response.json(data, { headers: { "Cache-Control": "public, max-age=" + ttl } });
      ctx.waitUntil(cache.put(key, entry).catch(() => {}));
    }
  }
  return reply(200, env, data, response.headers);
}

export default {
  async fetch(request, env, ctx) {
    if (request.method !== "GET") return new Response(null, { status: 405 });
    if (!env.SITE_ORIGIN || request.headers.get("Origin") !== env.SITE_ORIGIN)
      return new Response(null, { status: 403 });
    let target;
    try {
      target = route(new URL(request.url));
    } catch {
      return reply(400, env);
    }
    if (!target) return reply(400, env);
    try {
      return await read(request, env, ctx, target);
    } catch {
      return reply(502, env);
    }
  },
};
