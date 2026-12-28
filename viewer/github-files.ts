import type { Candidate } from "./github.ts";
import { box, btn, node } from "./widgets.ts";

function fileRow(file: Candidate, select: () => void) {
  const radio = node("input");
  radio.type = "radio";
  radio.name = "changed-file";
  radio.value = file.path;
  radio.onchange = select;
  const row = node("label", "gh-file");
  const leaf = file.path.split("/").at(-1)!;
  const name = node("span", "gh-filename");
  name.append(node("strong", "", leaf));
  if (file.likely) {
    const badge = node("span", "gh-kernel", "Likely kernel");
    badge.title = "Matched " + file.evidence + " in the diff";
    name.append(badge);
  }
  const directory = file.path.slice(0, -leaf.length);
  const info = node("span", "gh-file-info");
  info.append(name, node("span", "gh-path", directory || "Repository root"));
  const status = node("span", "gh-status", file.status);
  const mode = file.before && file.after ? "Compare" : file.after ? "After only" : "Before only";
  const meta = node("span", "gh-file-mode");
  const availability = node("span", "", mode);
  meta.append(availability, status);
  row.append(radio, info, meta);
  row.title = file.path;
  return {
    row,
    radio,
    customBefore(active: boolean) {
      availability.textContent = active ? "Compare" : mode;
    },
  };
}

export function filePicker(
  choices: Candidate[],
  onSelect: (file: Candidate | undefined, customBefore: (active: boolean) => void) => void,
  open: () => void,
) {
  const count = choices.filter((c) => c.likely).length;
  const list = box("gh-files");
  list.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      open();
    }
  };
  list.setAttribute("role", "radiogroup");
  list.setAttribute("aria-label", "Changed Python file");
  const toolbar = box("gh-filter");
  toolbar.setAttribute("role", "group");
  toolbar.setAttribute("aria-label", "Filter changed files");
  const search = node("input");
  search.type = "search";
  search.autocomplete = "off";
  search.spellcheck = false;
  search.placeholder = "Filter by path";
  search.setAttribute("aria-label", "Filter by path");
  const status = node("span", "gh-match-count");
  status.setAttribute("role", "status");
  const clear = btn(
    "Clear filters",
    () => {
      search.value = "";
      filter(false);
      search.focus();
    },
    "link",
  );
  const empty = box("gh-empty", node("span", "", "No matching files."), clear);
  let only = false;
  let selected: Candidate | undefined;
  const all = btn("All Python", () => filter(false), "", true);
  all.append(node("span", "", String(choices.length)));
  const kernels = btn("Likely kernels", () => filter(true), "", false);
  kernels.append(node("span", "", String(count)));
  const tabs = box("gh-scopes", all);
  if (count) tabs.append(kernels);
  else tabs.append(node("span", "gh-no-hints", "No kernel markers in this diff"));
  toolbar.append(tabs);
  if (choices.length > 4) toolbar.append(box("gh-search", status, search));
  const root = box("gh-picker", toolbar, list, empty);
  const entries = new Map(choices.map((c) => [c, fileRow(c, () => select(c))]));
  let previous: Candidate | undefined;
  function select(file?: Candidate) {
    if (selected === file) return;
    selected = file;
    if (file) previous = file;
    onSelect(file, (active) => {
      if (file) entries.get(file)!.customBefore(active);
    });
  }
  function filter(value: boolean) {
    only = value;
    all.setAttribute("aria-pressed", String(!only));
    kernels.setAttribute("aria-pressed", String(only));
    const query = search.value.trim().toLowerCase();
    const files = choices.filter((c) => (!only || c.likely) && c.path.toLowerCase().includes(query));
    const current = previous && files.includes(previous) ? previous : files[0];
    const rows = files.map((c) => {
      const { row, radio } = entries.get(c)!;
      radio.checked = c === current;
      return row;
    });
    list.replaceChildren(...rows);
    list.hidden = !rows.length;
    empty.hidden = !!rows.length;
    status.textContent = query ? rows.length + (rows.length === 1 ? " match" : " matches") : "";
    select(current);
    list.scrollTop = 0;
    const checked = list.querySelector<HTMLInputElement>(":checked")?.parentElement;
    if (checked && checked.offsetTop + checked.offsetHeight > list.clientHeight)
      list.scrollTop = checked.offsetTop;
  }
  search.oninput = () => filter(only);
  search.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      list.querySelector<HTMLInputElement>(":checked")?.focus();
    }
  };
  filter(false);
  return root;
}
