import { node, box, btn, bytes, stat, panel, rule } from "./widgets.ts";
import {
  checkLimits,
  defaultLimits,
  presetLimits,
  launchWork,
  operatorWork,
  roofline,
  timelineShares,
  type Work,
  type Limits,
} from "./performance.ts";
import { durationRule, summarizeCounters, validateCounters, type Counters } from "../collector/counters.ts";
import type { Operator } from "./review-compare.ts";
import type { Destination, Review } from "./review.ts";
import { pipelinePane } from "./pipeline-pane.ts";
import { chipLabel, publishedChips } from "../collector/source-settings.ts";

type Roof = ReturnType<typeof roofline>;
type Values = { rates?: Limits };
const num = (n: number, d = 2) =>
  n !== 0 && Math.abs(n) < 0.01 ? n.toPrecision(3) : n.toLocaleString("en-US", { maximumFractionDigits: d });
const pct = (x: number) => num(100 * x, 2) + "%";
const us = (ps: number) => num(ps / 1e6, 4) + " µs";
const hint = (text: string) => node("p", "flow-muted", text);

function chart(r: NonNullable<Roof["plot"]>) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "-16 -3 665 272");
  svg.setAttribute("role", "img");
  svg.setAttribute(
    "aria-label",
    "Roofline · " + num(r.intensity) + " FLOP/B at " + num(r.ceiling, 3) + " TFLOP/s",
  );
  const add = (name: string, attr: Record<string, string | number>, label = "") => {
    const n = document.createElementNS(svg.namespaceURI, name);
    for (const [k, v] of Object.entries(attr)) n.setAttribute(k, String(v));
    n.textContent = label;
    svg.append(n);
    return n;
  };
  const line = (x1: number, y1: number, x2: number, y2: number, cls: string) =>
    add("line", { x1, y1, x2, y2, class: cls });
  const label = (x: number, y: number, text: string, anchor = "middle", cls = "") =>
    add("text", { x, y, "text-anchor": anchor, class: cls }, text);
  const { ridge, intensity, peak, ceiling, achieved } = r;
  const lo = Math.floor(Math.log2(Math.min(ridge, intensity))) - 2,
    hi = Math.ceil(Math.log2(Math.max(ridge, intensity))) + 2;
  const low = Math.floor(Math.log2(Math.min((peak * 2 ** lo) / ridge, achieved ?? peak))) - 0.25;
  const high = Math.ceil(Math.log2(Math.max(peak, achieved ?? peak))) + 0.25;
  const x = (v: number) => 65 + (536 * (Math.log2(v) - lo)) / (hi - lo),
    y = (v: number) => 216 - (179 * (Math.log2(v) - low)) / (high - low);
  const tick = (v: number) => (v >= 1e4 || v < 0.01 ? v.toExponential(1) : num(v, 3));
  for (let i = lo; i <= hi; i += Math.ceil((hi - lo) / 6)) {
    const xx = x(2 ** i);
    line(xx, 30, xx, 216, "grid");
    label(xx, 234, tick(2 ** i));
  }
  for (let i = Math.ceil(low); i <= high; i += Math.ceil((high - low) / 5)) {
    const yy = y(2 ** i);
    line(65, yy, 601, yy, "grid");
    label(56, yy + 4, tick(2 ** i), "end");
  }
  label(65, 16, "TFLOP/s", "start");
  label(601, 257, "Arithmetic intensity · FLOP/B", "end");
  line(65, y((peak * 2 ** lo) / ridge), x(ridge), y(peak), "slope");
  line(x(ridge), y(peak), 601, y(peak), "peak");
  line(x(intensity), y(ceiling), x(intensity), 216, "guide");
  add("circle", { cx: x(intensity), cy: y(ceiling), r: 5, class: "bound" });
  if (achieved) add("circle", { cx: x(intensity), cy: y(achieved), r: 4, class: "observed" });
  label(601, 16, "Ridge " + num(ridge) + " FLOP/B", "end", "caption");
  return svg;
}

function modelBody(w: Work, rates: Limits, elapsed?: number) {
  const r = roofline(w, rates, elapsed),
    data = r.plot;
  const root = box("roof-results");
  const scope = r.preset
    ? chipLabel(r.preset) + (w.launch ? " · Device peaks" : " · Estimated share")
    : r.illustrative
      ? "Illustrative limits · no device calibration"
      : "User limits · verify precision and bandwidth scope";
  root.append(box("roof-scope", node("b", "", scope), node("span", "", w.scope + " · " + r.counted)));
  const details = panel("Resource floors");
  for (const c of r.costs) {
    const bar = box("perf-meter"),
      v = node("span", "");
    v.style.width = (100 * c.ns) / r.minimumNs + "%";
    bar.append(v);
    details.append(
      box("perf-cost", node("span", "", c.resource), bar, node("strong", "", num(c.ns, 3) + " ns")),
    );
  }
  if (data) {
    const draw = box("roof-chart", chart(data));
    draw.append(
      hint(
        "Log scales · Blue dot shows the modeled ceiling." +
          (data.achieved ? " Amber shows counted work / median duration." : ""),
      ),
    );
    const name = data.limiting.join(" + ");
    details.append(
      node(
        "h3",
        "",
        name + (data.limiting.length === 1 ? " sets the modeled limit" : " share the modeled limit"),
      ),
    );
    const next = data.crossover;
    if (next)
      details.append(
        hint(
          "With other costs fixed, " +
            pct(next.reduction) +
            " less " +
            (name === "GM" ? "traffic" : name + " work") +
            " brings the time floor to " +
            num(next.ns, 3) +
            " ns, where " +
            next.resource +
            " also limits the model.",
        ),
      );
    else if (data.limiting.length > 1)
      details.append(hint("Reducing one of these costs alone leaves the time floor unchanged."));
    if (data.above)
      details.append(
        node(
          "p",
          "review-error",
          "Rate exceeds the selected roof. Check workload, precision and scope before interpreting the result.",
        ),
      );
    else if (data.achieved)
      details.append(
        rule("Modeled roof", pct(data.achieved / data.ceiling) + " reached with supplied work counts"),
      );
    root.append(
      box(
        "flow-stats",
        stat(
          "Intensity",
          num(data.intensity) + " FLOP/B",
          num((r.cubeFlops ?? 0) + (r.vectorFlops ?? 0)) + " counted FLOP",
        ),
        stat("Roof", num(data.ceiling, 3) + " TFLOP/s", "Ideal overlap at this intensity"),
        stat("Time floor", num(r.minimumNs, 3) + " ns", "Longest resource time"),
        data.achieved
          ? stat("Observed rate", num(data.achieved, 3) + " TFLOP/s", "Supplied work / median call")
          : stat("Limiting resource", name, "Model only · no measured point"),
      ),
      box("roof-layout", draw, details),
    );
  } else {
    details.append(
      hint(
        "Enter " +
          (w.launch ? "per-call bytes and at least one FLOP count" : "the Vector FLOP count for this scope") +
          " to plot the roofline.",
      ),
    );
    const note = panel(
      "Workload",
      rule("GM traffic", r.gmBytes ? bytes(r.gmBytes) : "Not supplied"),
      rule("GEMM work", r.cubeFlops ? num(r.cubeFlops) + " FLOP" : "Not counted"),
      rule("Vector work", r.vectorFlops ? num(r.vectorFlops) + " FLOP" : "Not counted"),
    );
    root.append(box("roof-layout", note, details));
  }
  root.append(
    hint(
      [
        r.excluded,
        !w.launch && r.gmBytes ? num(r.gmBytes) + " GM bytes" : undefined,
        w.mixed ? w.gemms + " GEMMs · " + w.dtype + " input · 2 × M × N × K per tile" : undefined,
        w.launch
          ? "Use the same work per selected call. Counters alone give no FLOP total"
          : "GM requests approximate traffic. Physical HBM bytes and cache effects are unknown",
        "Excludes synchronization, contention and uncounted work.",
      ]
        .filter(Boolean)
        .join(" · "),
    ),
  );
  return { root, preset: r.preset };
}

function model(w: Work, state: Values, elapsed?: number) {
  const defaults = defaultLimits(w);
  const a = state.rates ? checkLimits(state.rates, w) : defaults;
  const head = box(
    "review-head",
    node("h2", "", "Roofline"),
    node("span", "flow-muted", w.scope + " · Use rates for the same scope as the work."),
  );
  const preset = node("select"),
    fields = box("perf-fields"),
    output = box("perf-output");
  preset.setAttribute("aria-label", "Roofline chip");
  preset.add(new Option("Custom / example", ""));
  preset.options[0].disabled = true;
  for (const chip of publishedChips) {
    if (presetLimits(w, chip)) preset.add(new Option(chipLabel(chip), chip));
  }
  const fill = box("roof-preset");
  if (preset.length > 1)
    fill.append(
      preset,
      node(
        "span",
        "",
        "Cube BF16/FP16 · Vector FP32 · " +
          (w.launch ? "Full device peaks" : "Equal bandwidth share per group · Rounded to whole units"),
      ),
    );
  else
    fill.append(node("span", "", "Use custom rates for this GEMM precision. Presets cover BF16 and FP16."));
  const entries = new Map<keyof Limits, HTMLInputElement>();
  let cubeGflops = a.cubeGflops;
  const draw = () => {
    const rates: Limits = { ...defaults, cubeGflops };
    try {
      for (const [k, input] of entries) {
        if (!input.value && input.validity.badInput) throw Error("Invalid number");
        if (input.value || input.required) rates[k] = input.valueAsNumber;
      }
      const el = modelBody(w, rates, elapsed);
      state.rates = rates;
      preset.value = el.preset ?? "";
      output.replaceChildren(el.root);
    } catch (e) {
      output.replaceChildren(node("p", "review-error", e instanceof Error ? e.message : String(e)));
    }
  };
  function field(k: keyof Limits, title: string, required = false) {
    const label = node("label", "", title),
      input = node("input");
    input.type = "number";
    input.min = "1";
    input.step = "1";
    input.required = required;
    input.placeholder = "Unknown";
    input.value = a[k]?.toString() ?? "";
    input.oninput = draw;
    input.setAttribute("aria-label", title);
    label.append(input);
    fields.append(label);
    entries.set(k, input);
  }
  preset.onchange = () => {
    const next = presetLimits(w, preset.value);
    if (!next) return;
    cubeGflops = next.cubeGflops;
    for (const [k, input] of entries) {
      if (next[k] !== undefined) input.value = String(next[k]);
    }
    draw();
  };
  if (w.mixed || w.launch) field("cubeGflops", "Cube · GFLOP/s", true);
  field("vectorGflops", "Vector · GFLOP/s", true);
  field("bandwidthGBs", "Bandwidth · GB/s", true);
  if (w.launch) {
    field("gmBytes", "GM bytes");
    field("cubeFlops", "GEMM FLOP");
  }
  field("vectorFlops", "Vector FLOP");
  head.append(
    btn(w.chip && presetLimits(w, w.chip) ? "Reset preset" : "Reset example", () => {
      cubeGflops = defaults.cubeGflops;
      for (const [k, input] of entries) input.value = defaults[k]?.toString() ?? "";
      draw();
    }),
  );
  draw();
  return box("perf-model", head, fill, fields, output);
}

function meter(label: string, value: number, detail: string) {
  const bar = box("perf-meter"),
    v = node("span", "");
  v.style.width = 100 * value + "%";
  bar.append(v);
  const row = box(
    "perf-meter-row",
    node("span", "", label),
    bar,
    node("strong", "", pct(value)),
    node("small", "", detail),
  );
  return row;
}

export function performancePane(
  f: Operator,
  traffic: number,
  state: Values,
  profiles: Review["pipeline"],
  open: (d: Destination) => void,
) {
  const rows = timelineShares(f.activity),
    root = box("perf-pane");
  if (profiles.activity || profiles.instructions) root.append(pipelinePane(profiles, open));
  const summary = box("perf-device");
  if (f.activity && rows.length) {
    const a = f.activity,
      selected = rows.filter((r) => r.fraction !== undefined);
    const title = box(
      "review-head",
      node("h2", "", "Recorded activity"),
      hint(
        (a.loss ? "Partial capture" : "Coverage unknown") +
          " · Union of recorded intervals / " +
          us(a.durationPs!) +
          " task. Gaps do not establish idle time.",
      ),
    );
    const list = box("perf-subcores");
    for (const name of ["CUBE", "VECTOR"]) {
      const group = selected.filter((g) => g.engine === name);
      if (!group.length) continue;
      const shares = group.map((g) => g.fraction!);
      title.append(
        node("strong", "", name + " " + pct(Math.min(...shares)) + " – " + pct(Math.max(...shares))),
      );
    }
    for (const r of rows) {
      const hot = r.pipes[0];
      const button = btn("", () => open({ core: r.core, view: "Activity", label: r.core }), "perf-core");
      const line = meter(
        r.core,
        r.fraction ?? 0,
        hot.pipe + " " + pct(hot.fraction) + " · largest recorded share",
      );
      if (r.fraction === undefined) line.querySelector("strong")!.textContent = "—";
      button.append(line);
      button.title = "Open activity · " + r.core;
      list.append(button);
    }
    summary.append(
      title,
      list,
      hint(
        "Each bar shows CUBE or VECTOR activity on one subcore. These are recorded fractions, independent of hardware utilization counters.",
      ),
    );
  } else
    summary.append(
      node(
        "p",
        "flow-note device",
        "No device intervals for this report. For measured pipe ratios, open kernel_details.csv with profiler_info.json as a separate capture.",
      ),
    );
  root.append(summary, model(operatorWork(f, traffic), state));
  return root;
}

export type CounterState = Values & {
  view: "Utilization" | "Calls" | "Roofline";
  slowOnly?: boolean;
  csvRow?: number;
};

function distribution(a: ReturnType<typeof summarizeCounters>, count: number, open: (slow: boolean) => void) {
  const { q1Ps, q3Ps, thresholdPs, slowRows } = a.tail;
  const details = panel("Call durations");
  const longest = btn("Row " + a.maxRow + " →", () => open(false));
  const metrics = box("duration-summary");
  for (const [label, value] of [
    ["Median", a.durationPs],
    ["P95", a.p95Ps],
    ["Max", a.maxPs],
  ] as const)
    metrics.append(box("", node("small", "", label), node("strong", "", us(value))));
  metrics.append(longest);
  details.append(metrics);
  if (thresholdPs === undefined) {
    details.append(
      hint("Slow-call flags need at least " + durationRule.minCalls + " calls in the selection."),
    );
    return details;
  }
  const label = slowRows.length + " of " + count + " calls above " + us(thresholdPs);
  details.append(slowRows.length ? btn(label + " →", () => open(true), "tail-link") : hint(label));
  const method = node("details", "duration-method");
  method.append(
    node("summary", "", "How calls are flagged"),
    hint("Q1 " + us(q1Ps) + " · Q3 " + us(q3Ps) + " · IQR " + us(q3Ps - q1Ps)),
    hint(
      "Duration must exceed both Q3 + " +
        durationRule.iqrMultiplier +
        " × IQR and the median by " +
        durationRule.minExcessPercent +
        "%. Percentiles use linear interpolation within this selection.",
    ),
  );
  details.append(method);
  if (!slowRows.length) return details;
  const table = node("table", "counter-deltas");
  const head = node("tr");
  for (const name of ["Median", "Slow", "Other", "Δ (pp)"]) head.append(node("th", "", name));
  table.append(head);
  for (const m of a.measures) {
    if (!m.split) continue;
    const { slow, other } = m.split;
    const tr = node("tr");
    tr.title = m.key;
    tr.append(
      node("td", "", m.key === "cube_utilization(%)" ? "Cube utilization" : m.label),
      node("td", "", pct(slow)),
      node("td", "", pct(other)),
      node("td", "", (slow > other ? "+" : "") + num((slow - other) * 100)),
    );
    table.append(tr);
  }
  if (table.rows.length > 1) details.append(box("flow-scroll", table));
  else details.append(hint("No counter covers both groups in full."));
  details.append(
    hint(
      "Slow vs. remaining calls · complete counters only. Differences can reflect input mix or scheduling as well as kernel behavior.",
    ),
  );
  return details;
}

export class CounterPanel {
  root: HTMLElement;
  model: { f: Counters };
  state: CounterState;
  baseline = undefined;
  constructor(root: HTMLElement, raw: unknown, saved?: CounterState) {
    this.root = root;
    this.model = { f: validateCounters(raw) };
    this.state = {
      view: saved?.view === "Calls" || saved?.view === "Roofline" ? saved.view : "Utilization",
      rates: saved?.rates ? checkLimits(saved.rates, launchWork) : undefined,
      slowOnly: saved?.slowOnly === true,
      csvRow: this.model.f.calls.find((c) => c.row === saved?.csvRow)?.row,
    };
  }
  key(k: string) {
    return false;
  }
  draw() {
    const f = this.model.f,
      s = this.state,
      a = summarizeCounters(f);
    const tabs = box("flow-tabs");
    for (const v of ["Utilization", "Calls", "Roofline"] as const)
      tabs.append(
        btn(
          v,
          () => {
            s.view = v;
            this.draw();
          },
          "flow-tab",
          s.view === v,
        ),
      );
    const scope = box(
      "review-scope",
      node(
        "span",
        "",
        f.level + " · PipeUtilization · " + f.calls.length + " selected calls · Full selection medians",
      ),
      node("span", "", f.marker ? f.marker + " · " + f.skipped + " skipped" : "Independent device capture"),
    );
    this.root.replaceChildren(box("flow-top", tabs), scope, hint(f.group));
    if (s.view === "Roofline") {
      this.root.append(model(launchWork, s, a.durationPs));
      return;
    }
    const item = (key: string, name: string, label: string) => {
      const m = a.measures.find((r) => r.key === key);
      return stat(name, m ? pct(m.median) : "—", m ? label + " · " + m.count + " calls" : "No counter");
    };
    this.root.append(
      box(
        "flow-stats",
        stat("Kernel duration", us(a.durationPs), us(a.minPs) + " – " + us(a.maxPs)),
        item("aic_mac_ratio", "Cube MAC", "aic_mac_ratio"),
        item("aiv_vec_ratio", "Vector", "aiv_vec_ratio"),
        item("cube_utilization(%)", "Cube utilization", "cube_utilization(%)"),
      ),
    );
    const slow = new Set(a.tail.slowRows);
    if (s.view === "Calls") {
      if (!slow.size) s.slowOnly = false;
      const calls = s.slowOnly ? f.calls.filter((c) => slow.has(c.row)) : f.calls;
      const selected = calls.findIndex((c) => c.row === s.csvRow);
      if (selected < 0) s.csvRow = undefined;
      const t = node("table", "mixed-sites counter-table"),
        h = node("tr");
      for (const name of ["CSV row", "Duration", ...a.measures.map((m) => m.label)])
        h.append(node("th", "", name));
      t.append(h);
      const windowSize = 100;
      let start = Math.floor(Math.max(0, selected) / windowSize) * windowSize;
      const previous = btn("Previous", () => {
          s.csvRow = undefined;
          start -= windowSize;
          show();
        }),
        next = btn("Next", () => {
          s.csvRow = undefined;
          start += windowSize;
          show();
        }),
        status = node("span", "flow-muted", "");
      const show = () => {
        t.replaceChildren(h);
        previous.disabled = !start;
        next.disabled = start + windowSize >= calls.length;
        status.textContent =
          start + 1 + "–" + Math.min(start + windowSize, calls.length) + " of " + calls.length;
        for (const row of calls.slice(start, start + windowSize)) {
          const tr = node("tr");
          if (slow.has(row.row)) tr.classList.add("slow-call");
          const pick = btn(
            String(row.row),
            () => {
              s.csvRow = row.row;
              t.querySelectorAll("button").forEach((el) =>
                el.setAttribute("aria-pressed", String(el === pick)),
              );
            },
            "flow-link",
            row.row === s.csvRow,
          );
          pick.title = "Focus CSV row " + row.row + " in the Agent brief";
          const cell = node("td");
          cell.append(pick);
          tr.append(cell, node("td", "", us(row.durationPs)));
          for (const m of a.measures) {
            const n = row.ppm[m.key];
            tr.append(node("td", "", n === undefined ? "—" : pct(n / 1e6)));
          }
          t.append(tr);
        }
      };
      show();
      const controls = box("review-head");
      if (slow.size)
        controls.append(
          btn(
            s.slowOnly ? "Show all calls" : "Slow calls only (" + slow.size + ")",
            () => {
              s.slowOnly = !s.slowOnly;
              this.draw();
            },
            "flow-link",
            s.slowOnly,
          ),
        );
      if (calls.length > windowSize) controls.append(previous, status, next);
      if (controls.childElementCount) this.root.append(controls);
      t.style.minWidth = 230 + a.measures.length * 99 + "px";
      this.root.append(
        hint(
          "Choose a CSV row to include it in the Agent brief. Rows start at 1 after the header. A dash means no reading." +
            (slow.size ? " Amber durations exceed " + us(a.tail.thresholdPs!) + "." : ""),
        ),
        box("flow-scroll counter-scroll", t),
      );
      if (s.csvRow !== undefined)
        t.querySelector<HTMLElement>('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
      return;
    }
    const plots = panel("Pipe ratios · median and range");
    const evidence = panel(
      "Pipeline evidence",
      hint(
        "This export contains per-call ratios. Even perfectly stable calls can have poor overlap or long waits.",
      ),
      rule("Overlap & compute gaps", "PipeTimeline · same subcore"),
      rule("Wait duration", "InstrTimeline · WAIT_* records"),
      rule("Load balance", "PipeTimeline · same-role subcores"),
      hint(
        "Open a matching operator trace to inspect these intervals. Ratios alone cannot reconstruct their timing.",
      ),
    );
    const timing = node("details", "call-variation");
    timing.append(
      node("summary", "", "Call variation · P95 " + us(a.p95Ps)),
      distribution(a, f.calls.length, (slowOnly) => {
        s.slowOnly = slowOnly;
        s.csvRow = slowOnly ? undefined : a.maxRow;
        s.view = "Calls";
        this.draw();
      }),
    );
    evidence.append(timing);
    for (const m of a.measures) {
      if (m.key === "cube_utilization(%)") continue;
      const el = meter(
        m.label,
        m.median,
        pct(m.min) + " – " + pct(m.max) + (m.count !== f.calls.length ? " · n=" + m.count : ""),
      );
      el.title = m.key + " · " + m.count + " calls";
      if (a.leaders.includes(m)) el.classList.add("dominant");
      plots.append(el);
    }
    plots.append(
      hint(
        "Teal marks the highest positive median per engine among complete counters. Activity can overlap. High ratios alone do not establish stalls.",
      ),
    );
    this.root.append(
      box("perf-counter-layout", plots, evidence),
      hint(
        "Cube MAC and Vector use their own engine denominators. The separate cube_utilization(%) field is shown as exported. No cycle ratios are added.",
      ),
    );
  }
}
