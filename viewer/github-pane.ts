import type { SourcePicker } from "./source-session.ts";
import { box, btn, node } from "./widgets.ts";
import {
  cachedPull,
  inspectLink,
  fetchSource,
  fetchHelpers,
  GitHubLimitError,
  localTime,
  parseBlob,
  sharedReader,
  type Ref,
  type Candidate,
} from "./github.ts";
import { filePicker } from "./github-files.ts";
import { decodeShare } from "./share.ts";
import { shareDialog } from "./share-pane.ts";

const $ = (id: string) => document.getElementById(id)!;
const dialog = document.querySelector("dialog")!;
const picker = $("files") as SourcePicker;
const start = $("start");
const form = $("remote") as HTMLFormElement;
const link = $("pr-link") as HTMLInputElement;
const load = $("list-files") as HTMLButtonElement;
const result = form.querySelector<HTMLElement>(".gh-result")!;
const error = form.querySelector<HTMLElement>(".source-error")!;
const back = $("back");
const progress = $("replay-progress");
const quota = $("gh-usage");
let clearQuota: number | undefined;
function showUsage(remaining: number, limit: number, reset: number) {
  quota.textContent =
    "GitHub API · " +
    remaining +
    "/" +
    limit +
    (sharedReader ? " left for the site" : " left for this network") +
    " · Resets at " +
    localTime(reset);
  quota.classList.toggle("low", remaining < 4);
  quota.hidden = false;
  window.clearTimeout(clearQuota);
  clearQuota = window.setTimeout(() => (quota.hidden = true), reset - Date.now());
}
const home = () => document.body.classList.contains("home");
let controller: AbortController | undefined;
let title = document.title;
function stop() {
  controller?.abort();
  controller = undefined;
  start.classList.remove("loading");
  $("replay").hidden = true;
  for (const control of form.querySelectorAll("button,input,select")) control.removeAttribute("disabled");
  updateAction();
}
function updateAction() {
  load.textContent = link.value.includes("#kpl=") ? "Open analysis" : "List files";
}
link.oninput = () => {
  updateAction();
  result.replaceChildren();
  error.textContent = "";
};
async function busy(
  button: HTMLButtonElement,
  job: (signal: AbortSignal) => Promise<void>,
  listing?: string,
) {
  stop();
  const work = (controller = new AbortController());
  const title = button.textContent;
  work.signal.addEventListener(
    "abort",
    () => {
      button.textContent = title;
    },
    { once: true },
  );
  error.textContent = "";
  button.textContent = "Loading…";
  for (const control of form.querySelectorAll("button,input,select")) control.setAttribute("disabled", "");
  try {
    await job(work.signal);
  } catch (e) {
    if (work.signal.aborted) return;
    error.textContent =
      e instanceof TypeError
        ? "Cannot reach the GitHub reader. Check the URL and connection or open local files."
        : (e as Error).message;
    if (e instanceof GitHubLimitError && listing) {
      const cached = cachedPull(listing);
      if (cached)
        error.append(
          " ",
          btn(
            "Use cached files · " + cached.head.slice(0, 10),
            () => {
              error.textContent = "";
              show(cached);
              result.prepend(node("p", "gh-partial", "Cached files only. This revision may be out of date."));
            },
            "link",
          ),
        );
    }
  } finally {
    if (controller === work) {
      button.textContent = title;
      stop();
      if (error.textContent) error.scrollIntoView({ block: "nearest" });
    }
  }
}
const active = () => home() && !dialog.open;
function describe(ref: Ref, label: string, path: boolean) {
  const line = box("gh-version", node("span", "", label), node("code", "", ref.sha.slice(0, 10)));
  if (path) line.append(node("span", "gh-pin-path", ref.repo + "/" + ref.path));
  line.title = ref.repo + "@" + ref.sha + " / " + ref.path;
  return line;
}
function show(data: Awaited<ReturnType<typeof inspectLink>>) {
  const { title, head, base, subtitle, choices, limited, total } = data;
  const summary = node("h3", "", title);
  summary.append(node("span", "", total + (total === 1 ? " changed file" : " changed files")));
  summary.title = (base ? subtitle + " " + base + " → " : "") + head;
  const revision = node(
    "span",
    "gh-revision",
    (base ? subtitle + " " + base.slice(0, 10) + " → " : "Root commit · ") + head.slice(0, 10),
  );
  result.replaceChildren(box("gh-summary", summary, revision));
  if (limited)
    result.append(node("p", "gh-partial", "Partial file list. Open local files if a path is missing."));
  if (!choices.length) {
    result.append(node("p", "", "No changed Python files found."));
    return;
  }
  const content = box("gh-selection");
  const drafts = new Map<Candidate, { open: boolean; url: string }>();
  let action: HTMLButtonElement | undefined;
  function selectFile(file: Candidate | undefined, customBefore: (active: boolean) => void) {
    action = undefined;
    error.textContent = "";
    content.replaceChildren();
    content.hidden = !file;
    if (!file) return;
    const choice = file;
    const refs = box("gh-ref");
    const leaf = choice.path.split("/").at(-1)!;
    const ambiguous = choices.some((other) => other !== choice && other.path.split("/").at(-1) === leaf);
    const selectedName = node("strong", "", ambiguous ? choice.path : leaf);
    selectedName.title = choice.path;
    const selection = box("gh-selected-file", selectedName);
    if (choice.evidence) selection.append(node("span", "", choice.evidence + " in diff"));
    selection.setAttribute("role", "status");
    const state = drafts.get(choice) ?? { open: false, url: "" };
    drafts.set(choice, state);
    const hint = node("p", "gh-guidance");
    const custom = node("details");
    const override = node("input");
    override.autocomplete = "off";
    override.inputMode = "url";
    override.value = state.url;
    custom.open = state.open;
    override.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        open.click();
      }
    };
    override.placeholder = "https://github.com/owner/repo/blob/<full-sha>/kernel.py";
    override.setAttribute("aria-label", "Before permalink");
    custom.append(
      node("summary", "", choice.before ? "Change Before" : "Add Before from GitHub"),
      override,
      node("p", "hint", "Paste a .py permalink. Press Y on the GitHub file page for a commit-pinned URL."),
    );
    const open = btn(
      "Open source",
      () =>
        void busy(open, async (signal) => {
          const before =
            choice.after && custom.open && override.value.trim() ? parseBlob(override.value) : choice.before;
          const selected = [before, choice.after].filter((r): r is Ref => !!r);
          const sources = await Promise.all(selected.map((r) => fetchSource(r, signal, showUsage)));
          if (signal.aborted || !active()) return;
          await picker.openSources(
            sources.map((file, i) => ({
              file,
              ref: selected[i],
              neighbors: choices.flatMap(({ before, after }) => {
                const ref = selected[i];
                const dir = ref.path.slice(0, ref.path.lastIndexOf("/") + 1);
                return [before, after].flatMap((other) =>
                  other &&
                  other.repo === ref.repo &&
                  other.sha === ref.sha &&
                  other.path !== ref.path &&
                  other.path.startsWith(dir) &&
                  !other.path.slice(dir.length).includes("/")
                    ? [other.path.slice(dir.length)]
                    : [],
                );
              }),
              side: selected[i] === choice.after ? "After" : "Before",
            })),
            signal,
          );
        }),
      "primary",
    );
    action = open;
    function refresh() {
      if (action !== open) return;
      state.open = custom.open;
      state.url = override.value;
      const manual = choice.after && custom.open && override.value.trim();
      let before = choice.before;
      refs.replaceChildren();
      if (manual) {
        try {
          before = parseBlob(override.value);
        } catch {
          before = undefined;
        }
      }
      customBefore(!!manual && !!before);
      const different =
        !!before &&
        !!choice.after &&
        (before.path !== choice.after.path || before.repo !== choice.after.repo);
      if (before) refs.append(describe(before, "Before", different));
      if (choice.after) refs.append(describe(choice.after, "After", different));
      refs.classList.toggle("gh-split", different);
      error.textContent = "";
      open.textContent = choice.after && (before || manual) ? "Open pair" : "Open source";
      hint.textContent = !choice.after
        ? "Removed file. Only Before is available."
        : manual && !before
          ? "Use a .py link with a full commit ID."
          : !before
            ? "No matching Before. Add an earlier version to compare."
            : "";
      hint.hidden = !hint.textContent;
    }
    custom.ontoggle = override.oninput = refresh;
    content.append(
      box("gh-action", box("gh-pins", selection, refs), open),
      hint,
      ...(choice.after ? [custom] : []),
    );
    refresh();
  }
  const files = filePicker(choices, selectFile, () => action?.click());
  result.append(files, content);
}
function clearLink() {
  if (location.hash.startsWith("#kpl=") || location.search) {
    try {
      history.replaceState(null, "", location.pathname);
    } catch {}
  }
}
function enter() {
  if (!home()) title = document.title;
  document.title = "KernelTempo";
  document.body.classList.add("home");
  $("notice").hidden = true;
  window.scrollTo(0, 0);
}
function leave() {
  document.body.classList.remove("home");
  back.textContent = "Back to results";
  window.scrollTo(0, 0);
}
async function replay(hash: string) {
  enter();
  if (dialog.open) dialog.close();
  result.replaceChildren();
  await busy(load, async (signal) => {
    start.classList.add("loading");
    $("replay").hidden = false;
    progress.textContent = "Reading shared analysis…";
    const data = await decodeShare(hash);
    if (signal.aborted) return;
    progress.textContent = "Loading pinned source · " + data.chip;
    const files = await Promise.all(data.sources.map((ref) => fetchSource(ref, signal, showUsage)));
    if (signal.aborted || !active()) return;
    progress.textContent = "Analyzing " + data.sources[0].kernel + "…";
    await picker.openSources(
      files.map((file, i) => ({ file, ref: data.sources[i], side: i ? "After" : "Before" })),
      signal,
      data,
      (n) => {
        if (!signal.aborted)
          progress.textContent = "Analyzing shape " + n + " of " + data.sheet!.rows.length + "…";
      },
    );
  });
}
form.onsubmit = (e) => {
  e.preventDefault();
  const input = link.value.trim();
  const hash = input.indexOf("#kpl=");
  if (hash !== -1) {
    void replay(input.slice(hash));
    return;
  }
  void busy(
    load,
    async (signal) => {
      result.replaceChildren();
      const data = await inspectLink(input, signal, showUsage);
      if (!signal.aborted && active()) show(data);
    },
    input,
  );
};
picker.readHelpers = (ref, names, signal) => fetchHelpers(ref, names, signal, showUsage);
picker.onLocal = () => {
  stop();
  clearLink();
  start.classList.remove("dragging");
};
picker.onReport = () => {
  if (home()) leave();
};
$("brand").prepend(document.querySelector("header h1 svg")!.cloneNode(true));
back.onclick = () => {
  stop();
  clearLink();
  document.title = title;
  leave();
};
$("browse").onclick = () => picker.click();
$("other-files").onclick = () => $("open").click();
$("cancel-replay").onclick = () => {
  stop();
  clearLink();
  link.focus();
};
document.addEventListener("dragover", () => start.classList.add("dragging"));
document.addEventListener("dragleave", (e) => {
  if (!e.relatedTarget) start.classList.remove("dragging");
});
const trigger = btn(
  "New",
  () => {
    clearLink();
    enter();
    error.textContent = "";
    link.focus();
    link.select();
  },
  "border",
);
trigger.title = "Open a GitHub pull request, commit or analysis link";
$("open").before(trigger);
const share = btn("Share", () => void shareDialog(picker), "primary");
share.id = "share";
$("save").after(share);
function route() {
  stop();
  if (location.hash.startsWith("#kpl=")) void replay(location.hash);
  else {
    enter();
    link.value = new URLSearchParams(location.search).get("url") ?? "";
    updateAction();
  }
}
window.addEventListener("hashchange", route);
route();
