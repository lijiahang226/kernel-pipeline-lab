export type Ref = { repo: string; sha: string; path: string };
declare const __WORKER_ORIGIN__: string;
const worker = typeof __WORKER_ORIGIN__ === "string" ? __WORKER_ORIGIN__ : "";
export const sharedReader = !!worker && location.protocol === "https:";
const endpoint = sharedReader ? worker : "https://api.github.com";
type Change = { filename: string; previous_filename?: string; status: string; patch?: string };
export type Candidate = {
  path: string;
  status: string;
  before?: Ref;
  after?: Ref;
  likely: boolean;
  evidence?: string;
};
const full = /^[0-9a-f]{40}$/i;
function pin(sha: string) {
  if (!full.test(sha)) throw Error("GitHub did not return a full commit ID.");
  return sha;
}
function parts(text: string) {
  let url;
  try {
    url = new URL(text.trim());
  } catch {
    throw Error("Paste a full public GitHub URL.");
  }
  const [, owner, project, kind, id, ...tail] = url.pathname.replace(/\/$/, "").split("/");
  if (
    url.origin !== "https://github.com" ||
    url.username ||
    url.password ||
    !owner ||
    !project ||
    !id ||
    !/^[\w-]+$/.test(owner) ||
    !/^[\w.-]+$/.test(project)
  )
    throw Error("Use an https://github.com/owner/repo link.");
  return { repo: owner + "/" + project, kind, id, tail };
}
export function parseLink(text: string) {
  const { repo, kind, id, tail } = parts(text);
  if (
    kind === "pull" &&
    /^[1-9]\d*$/.test(id) &&
    (!tail.length || (tail.length === 1 && ["files", "changes", "commits"].includes(tail[0])))
  )
    return { repo, kind, id };
  if (kind === "commit" && /^[a-f\d]{7,40}$/i.test(id) && !tail.length) return { repo, kind, id };
  if (kind === "pull" && tail.length === 2 && tail[0] === "commits" && full.test(tail[1]))
    return { repo, kind: "commit", id: tail[1] };
  throw Error("Paste a pull request or commit URL.");
}
function python(path: string) {
  if (
    !/\.py$/i.test(path) ||
    path.split("/").some((v) => !v || v === "." || v === ".." || /[\\\x00-\x1f]/.test(v))
  )
    throw Error("Expected a Python file path.");
  return path;
}
export function parseBlob(text: string): Ref {
  const { repo, kind, id, tail } = parts(text);
  if (kind !== "blob" || !full.test(id))
    throw Error("Use a .py permalink with a full commit ID. Press Y on the GitHub file page.");
  return { repo, sha: id, path: python(tail.map((v) => decodeURIComponent(v)).join("/")) };
}
function kernelEvidence(patch: string, removed: boolean) {
  let evidence: string | undefined;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@") || (line.startsWith("-") && !removed)) continue;
    const code = line.replace(/^[+ -]/, "").trimStart();
    if (/^#/.test(code)) continue;
    const launch = code.match(/^(?:with\s+)?(T\.(?:Mixed)?Kernel)\s*\(/);
    if (launch) return launch[1];
    const decorator = code.match(/^@(?:(?:\w+\.)*prim_func|(?:tilelang|tl)\.jit)\b/)?.[0];
    if (decorator && (!evidence || decorator.endsWith("prim_func"))) evidence = decorator;
  }
  return evidence;
}

export function candidates(repo: string, base: string | undefined, head: string, changes: Change[]) {
  if (base) pin(base);
  pin(head);
  return changes
    .filter((c) => /\.py$/i.test(c.filename))
    .map((c) => {
      const path = python(c.filename);
      const old = c.status === "renamed" ? c.previous_filename : path;
      const before =
        base && old && /\.py$/i.test(old) && !["added", "copied"].includes(c.status)
          ? { repo, sha: base, path: python(old) }
          : undefined;
      const after = c.status === "removed" ? undefined : { repo, sha: head, path };
      const evidence = kernelEvidence(c.patch ?? "", c.status === "removed");
      const likely = !!evidence;
      const rank =
        (/(?:^|\/)tilelang\//i.test(path) ? 4 : 0) +
        (/prefill|kernel/i.test(path) ? 1 : 0) -
        (/(^|\/)(tests?|test_[^/]+|__init__\.py)(\/|$)/i.test(path) ? 16 : 0);
      return { path, status: c.status, before, after, likely, evidence, rank };
    })
    .filter((c) => c.before || c.after)
    .sort((a, b) => Number(b.likely) - Number(a.likely) || b.rank - a.rank || a.path.localeCompare(b.path));
}
type Usage = (remaining: number, limit: number, reset: number) => void;
export class GitHubLimitError extends Error {}
export function localTime(time: number) {
  return new Date(time).toLocaleTimeString(undefined, { hour12: false });
}
async function request(repo: string, path: string, signal: AbortSignal, usage?: Usage) {
  const response = await fetch(endpoint + "/repos/" + repo + "/" + path, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
  });
  const headers = response.headers;
  const remaining = headers.get("x-ratelimit-remaining");
  const limit = Number(headers.get("x-ratelimit-limit"));
  const reset = Number(headers.get("x-ratelimit-reset")) * 1000;
  if (remaining !== null && limit > 0 && reset > Date.now() && !signal.aborted)
    usage?.(Number(remaining), limit, reset);
  if (!response.ok) {
    if (response.status === 403 || response.status === 429) {
      const retry = Number(headers.get("retry-after"));
      const exhausted = remaining === "0";
      const until = Math.max(exhausted ? reset : 0, retry > 0 ? Date.now() + retry * 1000 : 0);
      const when = until > Date.now() ? "at " + localTime(until) + " local time" : "later";
      if (exhausted)
        throw new GitHubLimitError(
          (sharedReader ? "Shared GitHub quota used up." : "GitHub anonymous quota used up on this network.") +
            " Retry " + when + " or open local files.",
        );
      const detail = await response.json().catch(() => null);
      if (retry > 0 || response.status === 429 || /rate limit/i.test(detail?.message ?? ""))
        throw new GitHubLimitError(
          "The service is temporarily limiting requests. Retry " + when + " or open local files.",
        );
      throw Error("GitHub denied access (403). Check that the repository and revision are public.");
    }
    if (response.status === 413) throw Error("Choose a regular Python file up to 1 MiB.");
    if (sharedReader && response.status >= 500)
      throw Error("The public GitHub reader is unavailable. Retry later or open local files.");
    if (response.status === 404)
      throw Error("Public repository, revision or path unavailable. Check the link or open local files.");
    throw Error("GitHub returned HTTP " + response.status + ". Check the link or retry later.");
  }
  return response.json();
}
type Listing = {
  title: string;
  head: string;
  base?: string;
  subtitle: string;
  limited: boolean;
  total: number;
  choices: Candidate[];
};
const listings = new Map<string, Listing>();
const sources = new Map<string, File>();
function remember<T>(cache: Map<string, T>, key: string, value: T) {
  cache.delete(key);
  if (cache.size >= 12) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
  return value;
}
function sourceKey(ref: Ref) {
  return ref.repo + "/" + ref.sha + "/" + ref.path;
}
export function cachedPull(text: string) {
  const { repo, kind, id } = parseLink(text);
  if (kind !== "pull") return;
  const prefix = repo + "/pull/" + id + "/";
  for (const [key, listing] of Array.from(listings).reverse()) {
    if (!key.startsWith(prefix)) continue;
    const choices = listing.choices.filter(
      (c) => (!c.before || sources.has(sourceKey(c.before))) && (!c.after || sources.has(sourceKey(c.after))),
    );
    if (choices.length) return { ...listing, choices, limited: false };
  }
}
export async function inspectLink(text: string, signal: AbortSignal, usage?: Usage) {
  signal.throwIfAborted();
  const { repo, kind, id } = parseLink(text);
  let key: string;
  let head: string,
    base: string | undefined,
    subtitle: string,
    limited: boolean,
    files: Change[],
    title: string;
  if (kind === "pull") {
    const pr = await request(repo, "pulls/" + id, signal, usage);
    head = pin(pr.head.sha);
    const range = pin(pr.base.sha) + "..." + head;
    key = repo + "/pull/" + id + "/" + range;
    const cached = listings.get(key);
    if (cached) return remember(listings, key, cached);
    const diff = await request(repo, "compare/" + range + "?per_page=1", signal, usage);
    base = pin(diff.merge_base_commit.sha);
    files = diff.files;
    limited = files.length >= 300 || files.length !== pr.changed_files;
    subtitle = "Merge base";
    title = repo + " #" + id;
  } else {
    key = repo + "/commit/" + id;
    const cached = listings.get(key);
    if (cached) return cached;
    const commit = await request(repo, "commits/" + id + "?per_page=100", signal, usage);
    head = pin(commit.sha);
    key = repo + "/commit/" + head;
    base = commit.parents.length ? pin(commit.parents[0].sha) : undefined;
    subtitle = commit.parents.length > 1 ? "First parent" : base ? "Parent" : "Root commit";
    title = repo + " · Commit";
    files = commit.files;
    limited = files.length >= 100;
  }
  return remember(listings, key, {
    title,
    head,
    base,
    subtitle,
    limited,
    total: files.length,
    choices: candidates(repo, base, head, files),
  });
}
export function validateRef(ref: Ref) {
  if (
    typeof ref?.repo !== "string" ||
    !/^[\w-]+\/[\w.-]+$/.test(ref.repo) ||
    [".", ".."].includes(ref.repo.split("/")[1]) ||
    typeof ref.sha !== "string" ||
    typeof ref.path !== "string" ||
    ref.path.length > 4096
  )
    throw Error("Invalid GitHub source reference.");
  pin(ref.sha);
  python(ref.path);
}
export async function fetchSource(ref: Ref, signal: AbortSignal, usage?: Usage) {
  signal.throwIfAborted();
  validateRef(ref);
  const path = python(ref.path).split("/").map(encodeURIComponent).join("/");
  const key = sourceKey(ref);
  const cached = sources.get(key);
  if (cached) return cached;
  const data = await request(ref.repo, "contents/" + path + "?ref=" + pin(ref.sha), signal, usage);
  if (
    data.type !== "file" ||
    data.path !== ref.path ||
    data.encoding !== "base64" ||
    data.size > 1048576 ||
    typeof data.content !== "string"
  )
    throw Error("Select a regular .py file up to 1 MiB.");
  const bytes = Uint8Array.from(atob(data.content), (c) => c.charCodeAt(0));
  if (!bytes.length || bytes.length !== data.size) throw Error("Empty or incomplete source file.");
  const file = new File([bytes], ref.sha.slice(0, 10) + " · " + ref.path.split("/").at(-1), {
    type: "text/x-python",
  });
  return remember(sources, key, file);
}

export async function fetchHelpers(ref: Ref, names: string[], signal: AbortSignal, usage?: Usage) {
  validateRef(ref);
  const dir = ref.path.slice(0, ref.path.lastIndexOf("/") + 1);
  const helpers: { name: string; raw: string }[] = [];
  const valid = [...new Set(names)].filter(
    (name) => /^[A-Za-z_]\w*\.py$/.test(name) && dir + name !== ref.path,
  );
  let size = 0;
  for (const name of valid.slice(0, 8)) {
    try {
      const file = await fetchSource({ ...ref, path: dir + name }, signal, usage);
      size += file.size;
      if (size > 1024 * 1024) break;
      helpers.push({ name, raw: await file.text() });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof GitHubLimitError || error instanceof TypeError || error instanceof DOMException)
        break;
    }
  }
  return helpers;
}
