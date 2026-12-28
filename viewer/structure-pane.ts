import { sourceStructure, type Structure } from "../collector/structure.ts";
import type { Kernel, SourceFile } from "../collector/python.ts";
import { box, btn, node, plot, chartRow } from "./widgets.ts";

type Site = Structure["sites"][number];
const color = (s: Site) =>
  s.engine === "Signal"
    ? s.label.includes("wait")
      ? "wait"
      : "event"
    : s.external
      ? "unknown"
      : s.engine === "CUBE" || s.engine === "VECTOR"
        ? "math"
        : "move";
export function showStructure(form: HTMLFormElement, file: SourceFile, k: Kernel) {
  const { sites, spaces, missing, truncated } = sourceStructure(file, k);
  const dialog = form.closest("dialog")!;
  const heading = document.getElementById("modal-title")!;
  const title = heading.textContent!;
  const host = box("structure-view"),
    tabs = box("flow-tabs"),
    chart = box("structure-chart"),
    detail = box("structure-detail");
  const back = btn(
    "Back to inputs",
    () => {
      host.remove();
      form.hidden = false;
      heading.textContent = title;
      dialog.scrollTop = 0;
    },
    "border",
  );
  const engines = node("select");
  engines.setAttribute("aria-label", "Engine scope");
  for (const owner of ["All", ...new Set(sites.map((s) => s.owner))]) engines.add(new Option(owner, owner));
  const filter = node("select");
  filter.setAttribute("aria-label", "Filter buffer");
  filter.add(new Option("All buffers", ""));
  const active = new Set(sites.flatMap((s) => [...s.reads, ...s.writes]));
  for (const [key, space] of spaces) if (active.has(key)) filter.add(new Option(key + " · " + space, key));
  const note = node("p", "hint"),
    coverage = node("details", "structure-coverage");
  const signals = sites.filter((s) => s.event).length;
  const summary = node(
    "summary",
    "",
    sites.length +
      " sites · " +
      active.size +
      " buffers · " +
      signals +
      " flag sites" +
      (missing.length ? " · " + missing.length + " opaque calls" : "") +
      (truncated ? " · partial listing" : ""),
  );
  coverage.append(
    summary,
    node(
      "p",
      "hint",
      "Each loop body appears once per call site. Both branches are included. Source order across engines does not imply execution order. Flag expressions are shown as written. " +
        (missing.length ? "Calls without expanded internals include " + missing.join(", ") + "." : "") +
        (truncated ? " Expansion stopped at the display limit." : ""),
    ),
  );
  if (missing.length || truncated) coverage.open = true;
  let view = "Dataflow",
    selected = sites.find((s) => s.reads.length || s.writes.length) ?? sites[0];
  const inspect = (s: Site) => {
    selected = s;
    detail.replaceChildren(
      node("b", "", s.owner + " · " + s.engine + " · L" + s.line),
      node("code", "", s.source),
      node("small", "", s.context || s.event || "Kernel body"),
    );
    for (const marker of chart.querySelectorAll<HTMLElement>("[data-site]"))
      marker.classList.toggle("chosen", marker.dataset.site === String(sites.indexOf(s)));
  };
  function marker(s: Site, label: string) {
    const b = btn(label, () => inspect(s), "site-mark " + color(s));
    b.dataset.site = String(sites.indexOf(s));
    b.title = s.owner + " · L" + s.line + " · " + s.label + " " + (s.event ?? s.context);
    b.setAttribute("aria-label", b.title);
    return b;
  }
  function names(ids: string[]) {
    const parent = box("site-names");
    for (const id of ids)
      parent.append(
        btn(
          id,
          () => {
            filter.value = id;
            draw();
          },
          "site-buffer",
        ),
      );
    if (!ids.length) parent.append(node("span", "hint", "—"));
    return parent;
  }
  function draw() {
    tabs.replaceChildren(
      ...["Dataflow", "Buffers", "Pipeline"].map((label) =>
        btn(
          label,
          () => {
            view = label;
            draw();
          },
          "flow-tab",
          label === view,
        ),
      ),
    );
    chart.replaceChildren();
    const all = sites.filter((s) => engines.value === "All" || s.owner === engines.value);
    const matches = (s: Site) =>
      !filter.value || s.reads.includes(filter.value) || s.writes.includes(filter.value);
    const list = all.filter(matches);
    note.textContent =
      view === "Dataflow"
        ? "Source reads → operation → writes. Select a name to follow that buffer."
        : view === "Buffers"
          ? "First to last reference in source order. Bars show possible uses across branches, not safe reuse points."
          : "Each scope follows its own source order. Purple marks set flags. Amber marks show waits, barriers or opaque calls.";
    if (view === "Dataflow") {
      for (const s of list) {
        if (s.event || (!s.external && !s.reads.length && !s.writes.length)) continue;
        chart.append(
          box(
            "site-flow",
            names(s.reads),
            marker(s, s.owner + " · L" + s.line + "\n" + s.label),
            names(s.writes),
          ),
        );
      }
    } else {
      const width = view === "Pipeline" ? 14 : 5;
      for (const owner of new Set(all.map((s) => s.owner))) {
        const group = all.filter((s) => s.owner === owner);
        if (!group.some(matches)) continue;
        const laneSet = box("structure-grid");
        laneSet.style.minWidth = 150 + group.length * width + "px";
        const keys = new Set(
          group.flatMap((s) => (view === "Pipeline" ? [s.engine] : [...s.reads, ...s.writes])),
        );
        for (const key of keys) {
          if (view === "Buffers" && filter.value && key !== filter.value) continue;
          const track = box("flow-track"),
            at: number[] = [];
          for (const [i, s] of group.entries()) {
            if (
              !matches(s) ||
              (view === "Pipeline" ? s.engine !== key : !s.reads.includes(key) && !s.writes.includes(key))
            )
              continue;
            at.push(i);
            const mark = marker(s, "");
            plot(mark, i, i + 1, group.length);
            if (view === "Buffers") mark.classList.add(s.writes.includes(key) ? "site-write" : "site-read");
            track.append(mark);
          }
          if (!at.length) continue;
          if (view === "Buffers") {
            const span = node("i", "site-range");
            plot(span, at[0], at.at(-1)! + 1, group.length);
            track.prepend(span);
          }
          const row = chartRow(
            key,
            view === "Buffers" ? (spaces.get(key) ?? "") : String(at.length),
            track,
            () => inspect(group[at[0]]),
          );
          row.title = key;
          laneSet.append(row);
        }
        chart.append(
          node("h3", "", owner + " · " + group.length + " source sites"),
          box("structure-scroll", laneSet),
        );
      }
    }
    if (!chart.childElementCount) {
      chart.append(node("p", "hint", "No matching sites. Change the scope or buffer filter."));
      detail.replaceChildren();
    } else {
      const visible = chart.querySelector<HTMLElement>("[data-site]");
      if (visible)
        inspect(
          list.includes(selected) && chart.querySelector('[data-site="' + sites.indexOf(selected) + '"]')
            ? selected
            : sites[Number(visible.dataset.site)],
        );
    }
    chart.scrollTop = 0;
  }
  engines.onchange = filter.onchange = draw;
  heading.textContent = k.name + " · Source structure";
  host.append(
    box("structure-top", back, engines, filter),
    node(
      "p",
      "structure-caption",
      "Explicit Cube and Vector scopes · Static sites only · No timing or overlap estimates",
    ),
    coverage,
    tabs,
    note,
    detail,
    chart,
  );
  form.hidden = true;
  form.after(host);
  dialog.scrollTop = 0;
  draw();
  back.focus({ preventScroll: true });
}
