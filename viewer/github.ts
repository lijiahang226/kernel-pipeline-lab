export type Ref = { repo: string; sha: string; path: string };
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
async function request(repo: string, path: string, signal: AbortSignal) {
  const response = await fetch("https://api.github.com/repos/" + repo + "/" + path, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
  });
  if (!response.ok) {
    if (response.status === 403 || response.status === 429)
      throw Error(
        "GitHub denied this request or the anonymous limit was reached. Retry later or open local files.",
      );
    if (response.status === 404)
      throw Error("Public repository, revision or path unavailable. Check the link or open local files.");
    throw Error("GitHub returned HTTP " + response.status + ". Check the link or retry later.");
  }
  return response.json();
}
export async function inspectLink(text: string, signal: AbortSignal) {
  const { repo, kind, id } = parseLink(text);
  let head: string,
    base: string | undefined,
    subtitle: string,
    limited: boolean,
    files: Change[],
    title: string;
  if (kind === "pull") {
    const pr = await request(repo, "pulls/" + id, signal);
    head = pin(pr.head.sha);
    const diff = await request(repo, "compare/" + pin(pr.base.sha) + "..." + head + "?per_page=1", signal);
    base = pin(diff.merge_base_commit.sha);
    files = diff.files;
    limited = files.length >= 300 || files.length !== pr.changed_files;
    subtitle = "Merge base";
    title = repo + " #" + id;
  } else {
    const commit = await request(repo, "commits/" + id + "?per_page=100", signal);
    head = pin(commit.sha);
    base = commit.parents.length ? pin(commit.parents[0].sha) : undefined;
    subtitle = commit.parents.length > 1 ? "First parent" : base ? "Parent" : "Root commit";
    title = repo + " · Commit";
    files = commit.files;
    limited = files.length >= 100;
  }
  return {
    title,
    head,
    base,
    subtitle,
    limited,
    total: files.length,
    choices: candidates(repo, base, head, files),
  };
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
export async function fetchSource(ref: Ref, signal: AbortSignal) {
  validateRef(ref);
  const path = python(ref.path).split("/").map(encodeURIComponent).join("/");
  const data = await request(ref.repo, "contents/" + path + "?ref=" + pin(ref.sha), signal);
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
  return new File([bytes], ref.sha.slice(0, 10) + " · " + ref.path.split("/").at(-1), {
    type: "text/x-python",
  });
}
