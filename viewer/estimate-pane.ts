import { viewport } from "./navigation.ts";
import { diagnosticPane } from "./diagnostic-pane.ts";
import { node, box, btn, stat, plot, chartRow, tickRow, panel, rule } from "./widgets.ts";
import { estimate, settings, keys, engines, ratesFor, resource, roughTime, type Rates } from "./estimate.ts";
import type { analyzeTir } from "./tir.ts";
import { chipLabel, hasSpecs, profile } from "../collector/source-settings.ts";
const interval = ([a, b]: number[]) => Math.round(a) + " – " + Math.round(b) + " ns";
const pct = (n: number | null) => (n === null ? "—" : n.toFixed(1) + "%");
export function setup(chip: string, r: Rates, update: (r: Rates) => void) {
  const details = node("details", "est-settings"),
    form = node("form"),
    fields = box("est-fields");
  const submit = node("button", "primary", "Apply rates");
  submit.type = "submit";
  for (const k of keys) {
    const [title, , min, max] = settings[k],
      input = node("input");
    input.type = "number";
    input.step = k === "cores" ? "1" : "any";
    input.value = String(r[k]);
    input.name = k;
    input.required = true;
    input.min = String(min);
    input.max = String(max);
    const label = node("label", "", title);
    label.append(input);
    fields.append(label);
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    const values = new FormData(form);
    update(ratesFor(chip, Object.fromEntries(keys.map((k) => [k, Number(values.get(k))]))));
  };
  form.append(
    fields,
    node(
      "p",
      "flow-muted",
      (hasSpecs(chip)
        ? "Default peaks for " +
          profile(chip).cores +
          " Cube / " +
          profile(chip).cores * 2 +
          " Vector use BF16/FP16 Cube and FP32 Vector rates from the Ascend 950 NPU Architecture White Paper, Table 3-1. "
        : "Device peaks are illustrative. ") +
        "Local bandwidth, issue and handoff costs and efficiencies are assumptions. Each group gets a fixed HBM share. Vector work counts 64-lane equivalents including loads and stores. The model excludes dispatch, cache state and compiler scheduling.",
    ),
    box(
      "actions",
      btn("Restore defaults", () => update(ratesFor(chip)), "border"),
      submit,
    ),
  );
  details.append(
    node(
      "summary",
      "",
      chipLabel(chip, r.cores) +
        "   /   " +
        r.cube +
        " TFLOP/s Cube   ·   " +
        r.vector +
        " TFLOP/s Vector   ·   " +
        r.hbm +
        " GB/s HBM   ·   Edit model",
    ),
    form,
  );
  return details;
}
export function timePane(
  root: HTMLElement,
  m: ReturnType<typeof analyzeTir>,
  i: number,
  rates: Rates | undefined,
  select: (j: number) => void,
  update: (r: Rates) => void,
  details: HTMLElement,
) {
  const f = m.f,
    t = estimate(m, rates);
  const { plan, tasks, r, full, rows, complete, covered, width } = t;
  const { end, spans, waiting, queue, overall, roles } = plan;
  const chart = box(
    "flow-chart mixed-chart est-chart",
    tickRow("Estimated", end * 1000, "ns", (ps) => String(Math.round(ps / 1000))),
  );
  chart.style.minWidth = Math.max(920, Math.min(5000, 430 + 13 * tasks.length)) + "px";
  for (const [lane, label] of engines.entries()) {
    const track = box("flow-track est-track");
    let total = 0;
    tasks.forEach(([l, kind], j) => {
      if (lane !== l) return;
      const [a, b] = spans[j];
      total += b - a;
      const hue = l === 2 || l === 5 ? "math" : l === 0 || l === 4 ? "read" : l === 1 ? "control" : "write";
      const bar = btn(
        "",
        () => select(j),
        "flow-op " + hue + (m.dependencies[i].includes(j) ? " match" : ""),
        j === i,
      );
      bar.dataset.op = String(j);
      bar.dataset.side = "Current";
      bar.append(node("span", "op-index", String(j + 1)));
      bar.title = j + 1 + "  " + f.steps[j].title + "  ·  " + interval([a, b]) + "  ·  " + roughTime(b - a);
      if (f.steps[j].stage !== undefined)
        bar.title += " · Stage " + f.steps[j].stage + " · Wave " + f.steps[j].wave;
      bar.setAttribute("aria-label", bar.title);
      if (waiting[j] > 0 || queue[j] > 0) {
        const mark = node("span", "est-wait");
        mark.title = "Dependency delay " + roughTime(waiting[j]) + " · GM queue " + roughTime(queue[j]);
        plot(mark, a - waiting[j] - queue[j], a, end);
        track.append(mark);
      }
      plot(bar, a, b, end);
      track.append(bar);
    });
    if (total) chart.append(chartRow(label, roughTime(total), track));
  }
  const gapLane = box("flow-track est-track");
  for (const [a, b] of overall.gaps) {
    const mark = node("span", "est-gap");
    plot(mark, a, b, end);
    mark.title = "No Cube or Vector compute · " + roughTime(b - a);
    gapLane.append(mark);
  }
  chart.append(chartRow("Compute gaps", roughTime(overall.gap), gapLane));
  const laneInfo = roles
    .filter((v) => v.active > 0)
    .map((v) =>
      rule(
        v.role,
        pct(v.overlapPct) +
          " overlap   ·   " +
          pct(v.gapPct) +
          " gaps   ·   " +
          roughTime(v.active) +
          " busy",
      ),
    );
  const block = panel(
    "Compute by role",
    ...laneInfo,
    node(
      "p",
      "flow-muted",
      "Per-role overlap uses MTE2 and MTE3, including local handoffs. White space before the first and after the last compute operation is excluded from gaps.",
    ),
  );
  const causes = panel(
    "Delay before operation " + (i + 1),
    rule("Interval", interval(spans[i])),
    rule("Duration", roughTime(spans[i][1] - spans[i][0])),
    rule("Dependency", roughTime(waiting[i])),
    rule("GM queue", roughTime(queue[i])),
  );
  causes.classList.add("est-causes");
  const p = plan.blockers[i];
  if (p >= 0)
    causes.append(btn("Last predecessor  ·  " + (p + 1) + "  " + f.steps[p].title, () => select(p)));
  if (plan.wait > 0)
    causes.append(
      btn(
        "Longest delay  ·  " +
          (plan.longest + 1) +
          "  " +
          f.steps[plan.longest].title +
          "  ·  " +
          roughTime(waiting[plan.longest]),
        () => select(plan.longest),
      ),
    );
  block.append(rule("GM in gaps", roughTime(plan.transferInGaps) + " of " + roughTime(overall.gap)));
  if (tasks[i][1] === resource.vector || tasks[i][1] === resource.direct)
    causes.append(rule("Lane work", tasks[i].slice(2, 2 + f.sids).join(" / ") + " units"));
  const chartNote = node(
    "p",
    "flow-note",
    "Block " +
      f.block +
      " / " +
      f.blocks +
      "   ·   " +
      (hasSpecs(f.source!.chip)
        ? "Rough estimate from source and chip specs"
        : "Source estimate with illustrative rates") +
      "   ·   Amber marks show dependency and bandwidth delays. These can coincide with work on other engines.",
  );
  const inspect = diagnosticPane([{ model: m, t, label: "Current" }], chart);
  root.append(
    chartNote,
    inspect.toggle,
    setup(f.source!.chip, r, update),
    tasks.length > 80 ? viewport(chart) : box("flow-scroll", chart),
    box(
      "flow-stats",
      stat(
        "Grid time",
        roughTime(full),
        "Block " + f.block + "   " + roughTime(end) + " · " + covered + "/" + f.blocks + " covered",
      ),
      stat(
        "GM overlap",
        pct(overall.overlapPct),
        roughTime(overall.overlap) + " of " + roughTime(overall.transfer),
      ),
      stat(
        "Compute gaps",
        pct(overall.gapPct),
        overall.gaps.length + " internal gaps · " + roughTime(overall.gap),
      ),
      stat("Dependency wait", roughTime(plan.wait), "Union across pipes after first issue"),
    ),
    inspect.details,
    box("flow-bottom", causes, block),
  );
  const load = panel(
    "Estimated core load",
    rule("Active groups", (t.activeCount ?? "—") + " / " + t.width + " · " + pct(t.activePct)),
    rule("Active group spread", pct(t.activeSpread)),
    rule("Active GM spread", pct(t.activeTrafficSpread)),
  );
  if (complete && full) {
    const bars = box("est-cores");
    const detail = node("p", "est-readout");
    detail.setAttribute("aria-live", "polite");
    for (const row of rows) {
      const col = node("button", "est-core");
      col.type = "button";
      const bar = node("span");
      bar.style.height = (100 * row.end) / full + "%";
      if (row.id === f.block % width) col.classList.add("current");
      col.title =
        "Group " +
        row.id +
        " · blocks " +
        row.blocks.sort((a, b) => a - b).join(", ") +
        " · " +
        roughTime(row.end) +
        " · " +
        row.traffic.toLocaleString("en-US") +
        " B";
      col.setAttribute("aria-label", col.title);
      const show = () => {
        detail.textContent = col.title;
        for (const element of bars.children) element.classList.toggle("current", element === col);
      };
      col.onfocus = col.onclick = col.onmouseenter = show;
      col.append(bar);
      bars.append(col);
      if (row.id === f.block % width) show();
    }
    load.append(
      bars,
      detail,
      node(
        "p",
        "flow-muted",
        "Groups 0–" +
          (rows.length - 1) +
          " · Round-robin mapping of logical blocks. Spread = (max − min) / max across groups with work. Active means assigned work. Physical scheduling may differ.",
      ),
    );
  } else
    load.append(
      node(
        "p",
        "flow-muted",
        covered +
          " of " +
          f.blocks +
          " paths covered. Grid estimates require all blocks. Limit 128 blocks and 4,096 distinct modeled operations.",
      ),
    );
  root.append(box("flow-bottom", load, details));
}
