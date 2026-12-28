import { crossGrid, compareScope, type CrossGrid } from "../collector/cross-analysis.ts";
import type { CrossResult } from "../collector/cross-source.ts";
import { btn, box, node } from "./widgets.ts";
import { timeline } from "./cross-chart.ts";
import { gridView, trialsView } from "./cross-grid.ts";

export function crossDashboard(
  initial: CrossResult[],
  load?: (side: number, block: number) => CrossResult,
  onBlock?: (block: number) => void,
  preloaded?: CrossGrid[],
) {
  const tabs = box("flow-tabs"),
    content = box("cross-content"),
    host = box("cross-dashboard", tabs, content);
  const buttons = new Map<string, HTMLButtonElement>();
  const aligned = initial.length === 1 || compareScope(initial[0], initial[1]);
  let plans = initial,
    grids = preloaded,
    view = "Pipeline",
    scope = aligned ? "Block" : "Full grid",
    epoch = 0;
  const failure = (e: unknown) => node("p", "source-error", e instanceof Error ? e.message : String(e));
  const drill = load
    ? (side: number, id: number) => {
        try {
          const pair = plans.every((r) => id < r.blocks);
          if (pair) {
            const next = plans.map((_, i) => load(i, id));
            if (next.length === 2) compareScope(next[0], next[1]);
            plans = next;
            onBlock?.(id);
            show("Pipeline");
          } else {
            const chosen = load(side, id);
            content.replaceChildren(
              box(
                "structure-top",
                btn("Return to grid", () => show("Grid"), "border"),
                node("b", "", (side ? "After" : "Before") + " only · No matching block"),
              ),
              timeline(chosen),
            );
          }
        } catch (e) {
          content.prepend(failure(e));
        }
      }
    : undefined;
  async function fill(id: number, section: HTMLElement) {
    const progress = node("p", "hint", "Expanding blocks…");
    progress.setAttribute("role", "status");
    const current = () => epoch === id && host.isConnected && host.closest("dialog")?.open !== false;
    const cancel = btn(
      "Stop",
      () => {
        epoch++;
        section.replaceChildren(
          node("p", "hint", "Stopped. No partial launch estimate."),
          btn("Restart analysis", () => show(view), "border"),
        );
      },
      "border",
    );
    section.replaceChildren(box("structure-top", progress, cancel));
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const complete: CrossGrid[] = [];
      for (const [i, m] of plans.entries()) {
        if (!current()) return;
        const label = plans.length === 1 ? "Full grid" : i ? "After" : "Before";
        const update = (count: number, total: number) =>
          (progress.textContent = label + " · " + count + " / " + total + " blocks");
        update(0, m.blocks);
        try {
          const g = await crossGrid(m, (j) => load!(i, j), update, current);
          if (!g) return;
          complete.push(g);
        } catch (e) {
          throw Error(label + " · " + (e as Error).message);
        }
      }
      if (!current()) return;
      grids = complete;
      show(view);
    } catch (e) {
      if (current())
        section.replaceChildren(
          failure(e),
          node(
            "p",
            "hint",
            "Full grid unavailable. Review branch controls for this block. No partial totals are shown.",
          ),
        );
    }
  }
  function show(next: string) {
    view = next;
    const id = ++epoch;
    for (const [key, b] of buttons) b.setAttribute("aria-pressed", String(key === view));
    content.replaceChildren();
    if (view === "Pipeline") {
      content.append(timeline(plans[0], plans[1]));
      return;
    }
    if (view === "What-if") {
      const options = box("structure-top trial-scope");
      for (const item of ["Block", "Full grid"]) {
        const choice = btn(
          item,
          () => {
            scope = item;
            show(view);
          },
          "border",
          item === scope,
        );
        if (item === "Block" && !aligned) {
          choice.disabled = true;
          choice.title = "Block counts differ.";
        }
        options.append(choice);
      }
      content.append(options);
      if (scope === "Block") {
        content.append(trialsView(plans));
        return;
      }
    }
    if (!grids) {
      const section = box("");
      content.append(section);
      void fill(id, section);
      return;
    }
    content.append(view === "Grid" ? gridView(grids, drill) : trialsView(plans, grids));
  }
  for (const name of ["Pipeline", "What-if", "Grid"]) {
    const b = btn(name, () => show(name), "flow-tab");
    buttons.set(name, b);
    tabs.append(b);
  }
  show(view);
  return host;
}
