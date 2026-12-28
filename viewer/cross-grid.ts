import type { CrossGrid } from "../collector/cross-analysis.ts";
import { scenarios, crossTrials } from "../collector/cross-analysis.ts";
import type { CrossResult } from "../collector/cross-source.ts";
import { box, node, stat, btn } from "./widgets.ts";
import { time, pct, savings, signed, rows } from "./cross-chart.ts";

export function trialsView(plans: CrossResult[], grids?: CrossGrid[]) {
  const pair = plans.length === 2;
  const base = grids ? grids.map((g) => g.variants) : plans.map(crossTrials);
  const heading = grids ? "Full grid" : "Block " + plans[0].block;
  const assumptions = plans.flatMap((m, i) => {
    const names = grids ? grids[i].assumptions : m.scenarios;
    return names.length ? [(pair ? (i ? "After · " : "Before · ") : "") + names.join(", ")] : [];
  });
  const cols = pair
    ? ["Change", "Before", "Reduction", "After", "Reduction"]
    : ["Change", "Span", "Saved time", "Reduction"];
  const values = scenarios.map((label, i) => {
    const items = [label];
    for (const result of base) {
      items.push(time(result[i]));
      if (!pair) items.push(i ? signed(result[0] - result[i]) : "—");
      const change = savings(result[0], result[i]);
      items.push(i && change !== null ? change.toFixed(2) + "%" : "—");
    }
    return items;
  });
  return box(
    "cross-trials",
    node("h3", "", heading + " · " + plans[0].chip),
    ...(assumptions.length
      ? [node("p", "cross-warning", "Scenario controls · " + assumptions.join(" / "))]
      : []),
    node(
      "p",
      "hint",
      "Each row reschedules the same events with one assumption changed. Positive reduction means a shorter span against that version’s baseline.",
    ),
    rows(cols, values),
    node(
      "p",
      "hint",
      "The transfer scenario reduces both HBM and local traffic while preserving issue costs. Zero handoff removes signal latency. Producer work and synchronization order still apply. All changes are model estimates.",
    ),
  );
}

const number = (v: number) => v.toLocaleString("en-US");
type Drill = (side: number, block: number) => void;
export function gridView(grids: CrossGrid[], drill?: Drill) {
  const root = box("cross-grid");
  const peak = Math.max(...grids.map((g) => g.full));
  if (grids.length === 2) {
    const [a, b] = grids;
    root.append(
      rows(
        ["Launch", "Blocks", "Span", "Active groups", "Span reduction"],
        grids.map((g, i) => [
          i ? "After" : "Before",
          number(g.blocks),
          time(g.full),
          g.active + " / " + g.width,
          i ? pct(savings(a.full, b.full)) : "—",
        ]),
      ),
    );
  }
  root.append(
    node(
      "p",
      "hint",
      "Logical block i runs on group i mod group count. Group times include successive blocks. The grid finishes when the slowest group finishes. Each group has one Cube and its Vector workers.",
    ),
  );
  grids.forEach((g, i) => {
    const name = grids.length === 2 ? (i ? "After" : "Before") : "Full grid";
    const head = box("structure-top", node("h3", "", name + " · " + number(g.blocks) + " blocks"));
    const map = box("cross-map");
    const actions = box("structure-top");
    const detail = box("structure-detail");
    const select = (id: number) => {
      const row = g.rows[id];
      for (const cell of map.querySelectorAll("button"))
        cell.setAttribute("aria-pressed", String(cell.dataset.id === String(id)));
      detail.replaceChildren(
        node(
          "b",
          "",
          "Group " +
            id +
            " · " +
            time(row.elapsed) +
            " · " +
            row.active +
            " active / " +
            row.count +
            " blocks",
        ),
        node(
          "code",
          "",
          "Compute " +
            time(row.compute) +
            "  ·  Transfer " +
            time(row.movement) +
            "  ·  Cross wait " +
            time(row.wait),
        ),
        node(
          "code",
          "",
          "HBM " +
            number(row.hbm) +
            " B  ·  Local " +
            number(row.local) +
            " B  ·  " +
            number(row.ops) +
            " timed operations",
        ),
        node(
          "code",
          "",
          "Cube " + number(row.cube) + "  ·  Vector " + number(row.vector) + " equivalent work units",
        ),
      );
      actions.replaceChildren();
      if (drill && row.longest >= 0)
        actions.append(
          btn("Open block " + row.longest, () => drill(i, row.longest), "border"),
          node("span", "hint", "Longest block in group " + id + " · " + time(row.peak)),
        );
    };
    for (const row of g.rows) {
      const cell = btn("", () => select(row.id), "cross-cell", false);
      cell.append(node("b", "", "G" + row.id), node("span", "", row.count ? time(row.elapsed) : "—"));
      cell.dataset.id = String(row.id);
      cell.classList.toggle("slowest", g.slowest.includes(row.id));
      cell.title = name + " · Group " + row.id + " · " + row.count + " blocks · " + time(row.elapsed);
      cell.setAttribute("aria-label", cell.title);
      const depth = peak ? row.elapsed / peak : 0;
      cell.style.backgroundColor = depth ? "hsl(216 66% " + (98 - depth * 57) + "%)" : "#f2f5f8";
      if (depth > 0.6) cell.style.color = "#fff";
      map.append(cell);
    }
    const slow = g.slowest[0];
    if (slow !== undefined) {
      select(slow);
      if (drill) head.append(btn("Inspect slowest group", () => drill(i, g.rows[slow].longest), "border"));
    } else select(0);
    root.append(
      head,
      box(
        "flow-stats",
        stat("Grid span", time(g.full), g.active + " / " + g.width + " active groups"),
        stat("Load spread", pct(g.spread), "Active min " + time(g.min)),
        stat("Above mean", time(g.tail), "Active mean " + time(g.mean)),
        stat("Last wave", pct(g.lastWavePct), g.tailCount + " / " + g.width + " active groups"),
      ),
      node(
        "p",
        "hint",
        "Group load · " +
          pct(g.occupancy) +
          " of group time occupied · ● Longest (" +
          g.slowest.length +
          ") · Scale 0 – " +
          time(peak),
      ),
      map,
      detail,
      actions,
    );
    if (g.assumptions.length)
      root.append(node("p", "cross-warning", "Scenario controls · " + g.assumptions.join(", ")));
  });
  root.append(
    node(
      "p",
      "hint",
      "Spread is (max − min) / max across active groups. Above mean is max − mean. Group occupancy divides summed block spans by grid span × group count. Last wave compares final-wave work time with the longest final-wave block × group count. Idle groups remain in both denominators.",
    ),
  );
  return root;
}
