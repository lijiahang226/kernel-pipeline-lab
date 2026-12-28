import { finder, viewport } from "./navigation.ts";
import { overview } from "./shape-batch.ts";
import { selectBar, selectedSource, type CompareState } from "./selection.ts";
import { vectorButton } from "./vector-pane.ts";
import { engines, type Rates, type Estimate } from "./estimate.ts";
import { diagnosticPane, groupInfo } from "./diagnostic-pane.ts";
import { setup } from "./estimate-pane.ts";
import { compareSource, type Metric } from "./source-compare.ts";
import { analyzeTir, type Tir } from "./tir.ts";
import { node, box, btn, plot, chartRow, tickRow, bytes } from "./widgets.ts";

const time = (v: number) =>
  v >= 1000 ? (v / 1000).toFixed(2) + " µs" : v !== 0 && v < 1 ? "<1 ns" : Math.round(v) + " ns";
const sign = (v: number) => (v > 0 ? "+" : v < 0 ? "−" : "");
export function value(m: Metric, k: "before" | "after" | "delta") {
  const v = m[k];
  if (v === null) return "—";
  const n = Math.abs(v),
    d = k === "delta";
  const text =
    m.unit === "%"
      ? n.toFixed(1) + (d ? " pp" : "%")
      : m.unit === "ns"
        ? time(n)
        : m.unit === "B"
          ? bytes(n)
          : n.toLocaleString("en-US");
  return (d ? sign(v) : "") + text;
}
export const relative = (m: Metric) =>
  m.changePct === null ? "—" : sign(m.changePct) + Math.abs(m.changePct).toFixed(1) + "%";

export const metricLabel = (name: string) =>
  name === "Peak live UB" ? "Block UB peak" : name === "Active group spread" ? "Active spread" : name;
export function pairValue(m: Metric, metrics: Metric[]) {
  if (m.name === "Active groups") {
    const width = metrics.find((x) => x.name === "Group capacity")!;
    const show = (k: "before" | "after") => value(m, k) + " / " + value(width, k);
    return show("before") === show("after") ? show("before") : show("before") + " → " + show("after");
  }
  return value(m, "before") + " → " + value(m, "after");
}
function table(metrics: Metric[], open: (name: string) => void) {
  const filter = node("input");
  filter.type = "checkbox";
  const label = node("label", "pair-filter");
  label.append(filter, "Changed metrics only");
  const t = node("table", "pair-table"),
    h = t.createTHead().insertRow();
  for (const col of ["Metric", "Before", "After", "After − Before", "Change"]) h.append(node("th", "", col));
  function render() {
    t.querySelector("tbody")?.remove();
    const body = t.createTBody();
    let section = "";
    for (const m of metrics) {
      if (filter.checked && (m.before === m.after || m.delta === 0)) continue;
      if (section !== m.section) {
        const head = node("th", "pair-group", (section = m.section));
        head.colSpan = 5;
        body.insertRow().append(head);
      }
      const row = body.insertRow();
      const label = node("th", "", metricLabel(m.name));
      if (m.name.startsWith("Peak live ")) {
        label.replaceChildren(
          btn(
            metricLabel(m.name),
            () => open(m.name.slice(10)),
            m.name === "Peak live UB" ? "flow-link inspect-ub" : "flow-link",
          ),
        );
      }
      label.scope = "row";
      row.append(
        label,
        ...(["before", "after", "delta"] as const).map((k) => node("td", k, value(m, k))),
        node("td", "", relative(m)),
      );
    }
    if (!body.rows.length) {
      const cell = body.insertRow().insertCell();
      cell.colSpan = 5;
      cell.textContent = "No differences for these inputs.";
    }
  }
  filter.onchange = render;
  render();
  return box("pair-metrics", label, box("flow-scroll", t));
}

function loads(before: Estimate, after: Estimate) {
  const details = node("details", "pair-loads");
  details.append(node("summary", "", "Core load by group"));
  if (before.full === null || after.full === null) {
    details.append(
      node(
        "p",
        "flow-note",
        "Full grid required. Covered blocks · Before " + before.covered + " / After " + after.covered,
      ),
    );
    return details;
  }
  const end = Math.max(before.full, after.full),
    chart = box("pair-groups");
  const readout = node("p", "est-readout");
  readout.setAttribute("aria-live", "polite");
  for (const a of before.rows) {
    const b = after.rows[a.id];
    const label =
      "Group " +
      a.id +
      " · Before " +
      time(a.end) +
      " / " +
      bytes(a.traffic) +
      " · After " +
      time(b.end) +
      " / " +
      bytes(b.traffic);
    const col = btn(
      "",
      () => {
        readout.textContent = label;
      },
      "pair-core",
    );
    col.setAttribute("aria-label", label);
    col.onfocus = col.onmouseenter = () => {
      readout.textContent = label;
    };
    for (const [entry, side] of [
      [a, "a"],
      [b, "b"],
    ] as const) {
      const bar = node("span", "pair-" + side);
      bar.style.height = (entry.end / end) * 100 + "%";
      col.append(bar);
    }
    if (!a.id) readout.textContent = label;
    chart.append(col);
  }
  details.append(
    node(
      "p",
      "flow-note",
      "Before (left) · " +
        groupInfo(before) +
        " / After (right) · " +
        groupInfo(after) +
        ". Bars show groups with launched blocks. Active spread = (max − min) / max across groups with work. Blocks are assigned round-robin.",
    ),
    box("flow-scroll", chart),
    readout,
  );
  return details;
}

export function comparePane(
  baseline: Tir,
  m: ReturnType<typeof analyzeTir>,
  rates: Rates | undefined,
  update: (r: Rates) => void,
  state: CompareState,
  summary?: HTMLElement,
) {
  const a = analyzeTir(baseline),
    b = m.f;
  const { before, after, metrics } = compareSource(a, m, rates);
  const entries = [
    { f: baseline, model: a, t: before, label: "Before" as const, side: "a" },
    { f: b, model: m, t: after, label: "After" as const, side: "b" },
  ];
  const end = Math.max(before.plan.end, after.plan.end);
  const makeAxis = (count: number) =>
    tickRow(
      "Block " + b.block,
      end * 1000,
      end < 1000 ? "ns" : "µs",
      (ps) => (end < 1000 ? String(Number((ps / 1000).toFixed(2))) : (ps / 1e6).toFixed(count > 64 ? 3 : 2)),
      count,
    );
  let axis = makeAxis(8);
  const chart = box("flow-chart est-chart pair-chart", axis);
  chart.classList.toggle(
    "dense",
    entries.some(({ t }) => t.tasks.length > 80),
  );
  const detail = node("p", "pair-detail", "Select an operation for its Python line, interval and delays.");
  detail.setAttribute("aria-live", "polite");
  const action = box("pair-action");
  const restored = selectedSource(state, baseline, b)?.pick;
  if (!restored) state.compare = undefined;
  let selected: HTMLButtonElement | undefined;
  for (const [lane, title] of [...engines, "Compute gaps"].entries()) {
    const gaps = lane === engines.length;
    if (!gaps && !entries.some(({ t }) => t.tasks.some(([l]) => lane === l))) continue;
    for (const { f, model, t, label, side } of entries) {
      const track = box("flow-track est-track");
      const { spans, queue, waiting, overall } = t.plan;
      let total = 0;
      if (gaps) {
        total = overall.gap;
        for (const [start, stop] of overall.gaps) {
          const mark = node("span", "est-gap");
          plot(mark, start, stop, end);
          mark.title = label + " · No compute · " + time(stop - start);
          track.append(mark);
        }
      } else
        t.tasks.forEach(([l], j) => {
          if (l !== lane) return;
          const [start, stop] = spans[j],
            s = f.steps[j];
          total += stop - start;
          const info = [
            label + "  #" + (j + 1),
            s.title,
            "L" + s.line,
            ...(s.stage === undefined ? [] : ["Stage " + s.stage + " · Wave " + s.wave]),
            time(start) + " – " + time(stop),
            time(stop - start),
            "Dependency " + time(waiting[j]),
            "GM queue " + time(queue[j]),
          ];
          if (s.bytes) info.push(bytes(s.bytes));
          const name = (id: string) => model.buffers.get(id)!.name;
          const bar = btn(
            "",
            () => {
              selected?.setAttribute("aria-pressed", "false");
              selected = bar;
              bar.setAttribute("aria-pressed", "true");
              const pick = selectBar(state, label, f, j);
              detail.title =
                bar.title + "   ·   " + s.reads.map(name).join(", ") + " → " + s.writes.map(name).join(", ");
              detail.textContent = detail.title;
              action.replaceChildren();
              if (s.programs) action.append(vectorButton(f, j, pick, label));
            },
            "flow-op",
            false,
          );
          bar.append(node("span", "op-index", String(j + 1)));
          bar.dataset.op = String(j);
          bar.dataset.side = label;
          bar.title = info.join(" · ");
          bar.setAttribute("aria-label", bar.title);
          if (waiting[j] || queue[j]) {
            const mark = node("span", "est-wait");
            mark.title = "Dependency " + time(waiting[j]) + " · GM queue " + time(queue[j]);
            plot(mark, start - waiting[j] - queue[j], start, end);
            track.append(mark);
          }
          plot(bar, start, stop, end);
          track.append(bar);
          if (restored?.side === label && restored.index === j) bar.click();
        });
      const row = chartRow(side.toUpperCase() + "  " + title, total ? time(total) : "—", track);
      row.classList.add("pair-" + side);
      chart.append(row);
    }
  }
  const inspect = diagnosticPane(entries, chart);
  if (state.compareCritical === true) inspect.toggle.click();
  inspect.toggle.addEventListener("click", () => {
    state.compareCritical = chart.classList.contains("show-path");
  });
  const ops = [...chart.querySelectorAll<HTMLButtonElement>(".flow-op")].sort((a, b) =>
    a.dataset.side === b.dataset.side
      ? Number(a.dataset.op) - Number(b.dataset.op)
      : a.dataset.side === "Before"
        ? -1
        : 1,
  );
  const find = finder(
    "Find operation",
    ops.map((b) => b.title),
    (j) => {
      const bar = ops[j];
      bar.click();
      bar.scrollIntoView({ block: "nearest", inline: "center" });
    },
    () => (selected ? ops.indexOf(selected) : -1),
  );
  const files = entries.map(({ f, label, side }) =>
    box(
      "pair-file pair-" + side,
      node("b", "", side.toUpperCase() + "  " + label),
      node("span", "", f.file + " · " + f.sha256.slice(0, 10)),
    ),
  );
  const zoom = node("select");
  zoom.setAttribute("aria-label", "Time scale");
  for (const [i, label] of ["Fit", "2×", "4×", "8×", "16×", "32×"].entries())
    zoom.add(new Option(label, String(2 ** i)));
  zoom.addEventListener("change", () => {
    state.compareZoom = Number(zoom.value);
    const count = 8 * state.compareZoom;
    const next = makeAxis(count);
    axis.replaceWith(next);
    axis = next;
    chart.style.setProperty("--division", 100 / count + "%");
  });

  if ([2, 4, 8, 16, 32].includes(state.compareZoom ?? 1)) {
    zoom.value = String(state.compareZoom);
    zoom.dispatchEvent(new Event("change"));
  }
  const inputs = node("details", "pair-inputs");
  inputs.append(node("summary", "", "Inputs"), node("code", "", b.source!.parameters));
  const headline = box(
    "pair-headline",
    ...overview
      .flatMap((name) => metrics.filter((m) => m.name === name))
      .map((d) =>
        box(
          "pair-stat",
          node("span", "", metricLabel(d.name)),
          node("strong", "", pairValue(d, metrics)),
          node(
            "small",
            "",
            d.name === "Active groups"
              ? "Δ " + value(d, "delta")
              : value(d, "delta") + (d.changePct === null ? "" : "   /   " + relative(d)),
          ),
        ),
      ),
  );
  const note =
    (before.complete && after.complete ? "" : "Incomplete grid. Missing estimates are shown as —. ") +
    "Source estimates · Block " +
    b.block +
    " of " +
    b.blocks +
    " · Active groups " +
    pairValue(metrics.find((x) => x.name === "Active groups")!, metrics) +
    " · Amber shows delays · Other tabs show After.";
  return box(
    "pair-pane",
    box("pair-head", box("pair-files", ...files), inputs, inspect.toggle, zoom),
    node("p", "flow-note", note),
    summary ?? headline,
    box("pair-timeline", box("pair-status", find, detail, action), viewport(chart, zoom)),
    inspect.details,
    loads(before, after),
    setup(b.source!.chip, before.r, update),
    node(
      "p",
      "flow-note",
      "Grid time is the last group finish. Active groups show static work assignment. Legacy spreads include idle groups with launched blocks. Grid max live UB is the largest block peak. Other pipeline and storage values cover the selected block. GM overlap is the share of GM time during compute. Gaps exclude startup and drain. Wait combines overlapping dependency delays. Rate differences are in percentage points (pp).",
    ),
    table(metrics, inspect.openPeak),
  );
}
