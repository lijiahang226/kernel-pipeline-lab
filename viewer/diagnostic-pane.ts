import {
  coverage,
  criticalPath,
  peakDetails,
  sensitivity,
  trialDuration,
  type Analyzed,
} from "./diagnostics.ts";
import { engines, type Estimate } from "./estimate.ts";
import { node, box, btn, bytes, rule } from "./widgets.ts";

const note = (s: string) => node("p", "flow-note", s);
const pct = (n: number | null) => (n === null ? "—" : n.toFixed(2) + "%");
const ns = (n: number) => n.toFixed(1) + " ns";
export function ranges(ids: number[]) {
  const result: string[] = [];
  for (let i = 0; i < ids.length; i++) {
    const start = ids[i];
    while (ids[i + 1] === ids[i] + 1) i++;
    result.push(start === ids[i] ? String(start) : start + "–" + ids[i]);
  }
  return result.join(", ") || "—";
}
export function groupInfo(t: Estimate) {
  return (
    (t.activeCount ?? "—") +
    " / " +
    t.width +
    " active · " +
    pct(t.activeSpread) +
    " spread · Last groups " +
    ranges(t.slowest)
  );
}
function section(title: string, build: () => HTMLElement) {
  const d = node("details", "inspect");
  d.append(node("summary", "", title));
  d.ontoggle = () => {
    if (d.open && d.childElementCount === 1) d.append(build());
  };
  return d;
}
function preview(list: HTMLElement, limit: number) {
  const items = Array.from(list.children) as HTMLElement[];
  if (items.length <= limit) return list;
  const toggle = btn(
    "",
    () => show(toggle.getAttribute("aria-expanded") !== "true"),
    "flow-link expand-list",
  );
  function show(full: boolean) {
    for (const [i, item] of items.entries()) item.hidden = !full && i >= limit;
    toggle.textContent = full
      ? "Show first " + limit
      : "Show all " + items.length + " · " + (items.length - limit) + " more";
    toggle.setAttribute("aria-expanded", String(full));
  }
  show(false);
  return box("", list, toggle);
}
function experiment({ label, model, t }: Analyzed) {
  const pick = node("select");
  pick.setAttribute("aria-label", label + " operation to shorten");
  pick.add(new Option("Test a 20% shorter operation…", ""));
  model.f.steps.forEach((s, i) =>
    pick.add(new Option("#" + (i + 1) + "  L" + s.line + "  " + s.title, String(i))),
  );
  const result = node("p", "est-readout");
  result.setAttribute("aria-live", "polite");
  pick.onchange = () => {
    if (!pick.value) {
      result.textContent = "";
      return;
    }
    const { blockNs, deltaNs } = trialDuration(t, Number(pick.value));
    result.textContent =
      "Rescheduled block  " + ns(t.plan.end) + " → " + ns(blockNs) + "  ·  Δ " + ns(deltaNs);
  };
  return box("trial", pick, result);
}
function probes(entries: Analyzed[]) {
  const s = sensitivity(entries);
  if (!s) return note("Full grid required for all versions.");
  const result = box("probe-body");
  const table = node("table", "pair-table"),
    h = table.createTHead().insertRow();
  const pair = entries.length === 2;
  for (const text of [
    "Assumption",
    "Factor",
    "Value",
    ...entries.map((e) => e.label + " grid"),
    ...(pair ? ["Change"] : []),
  ])
    h.append(node("th", "", text));
  const body = table.createTBody();
  for (const v of s.samples) {
    const tr = body.insertRow();
    tr.append(node("th", "", v.label));
    for (const x of [
      v.multiplier < 1 ? "−20%" : "+20%",
      Number(v.value.toPrecision(5)) + (v.clipped ? " *" : ""),
      ...v.ns.map(ns),
      ...(pair ? [pct(v.changePct)] : []),
    ])
      tr.insertCell().textContent = x;
  }
  result.append(
    note(
      s.rangePct
        ? "Grid change " +
            pct(s.baselinePct) +
            " · Sweep " +
            s.rangePct.map(pct).join(" to ") +
            " · " +
            (s.signFlip ? "Direction reversed in the sweep" : "No direction reversal in the sweep")
        : "Grid baseline " + ns(s.baselineNs[0]),
    ),
    note(
      "Each row reschedules the full grid with one setting varied. " +
        (s.samples.some((v) => v.clipped) ? "* marks a bound. " : "") +
        "This range describes model sensitivity and gives no statistical error bound.",
    ),
    box("flow-scroll", table),
  );
  return result;
}

export function diagnosticPane(entries: Analyzed[], chart: HTMLElement) {
  const block = entries[0].model.f.block;
  const columns = (render: (e: Analyzed, i: number) => HTMLElement) =>
    box(
      "inspect-grid",
      ...entries.map((e, i) =>
        box(
          "inspect-column " + (i ? "pair-b" : "pair-a"),
          node("h3", "", e.label + "  ·  Block " + block),
          render(e, i),
        ),
      ),
    );
  const bars = entries.map(
    (e) =>
      new Map(
        [...chart.querySelectorAll<HTMLButtonElement>(".flow-op")]
          .filter((n) => n.dataset.side === e.label)
          .map((n) => [Number(n.dataset.op), n]),
      ),
  );
  const paths = entries.map(({ model, t }) => criticalPath(t, model));
  paths.forEach((p, i) =>
    bars[i].forEach((bar, op) => {
      if (p.slack[op] !== undefined) bar.title += " · Slack " + ns(p.slack[op]);
    }),
  );
  function focus(i: number, ops: number[]) {
    const panel = bars[i],
      first = panel.get(ops[0]);
    if (!first) return;
    for (const bar of chart.querySelectorAll(".related")) bar.classList.remove("related");
    for (const op of ops) panel.get(op)?.classList.add("related");
    first.focus({ preventScroll: true });
    if (entries.length === 2) first.click();
    first.scrollIntoView({ block: "center", inline: "center" });
  }
  const toggle = btn(
    "Critical path",
    () => {
      const active = chart.classList.toggle("show-path");
      toggle.setAttribute("aria-pressed", String(active));
      paths.forEach((p, i) => bars[i].forEach((n, op) => n.classList.toggle("critical", p.all.has(op))));
    },
    "border path-switch",
    false,
  );
  toggle.title = "Highlight all tied critical paths in this block";
  const path = section("Critical path details", () =>
    box(
      "",
      note(
        "The switch highlights all tied paths. Each list follows one chain that determines the block finish in this schedule. The previous operation ends when the next starts. A delay can overlap other work. Durations do not predict savings.",
      ),
      columns(({ model: m, t }, i) => {
        const p = paths[i];
        const list = box("inspect-list");
        for (const { op, reasons, ties } of p.links) {
          const s = m.f.steps[op],
            [start, end] = t.plan.spans[op];
          const row = btn(
            "#" + (op + 1) + "  L" + s.line + "  " + s.title,
            () => focus(i, [op]),
            "inspect-link",
          );
          row.append(
            node(
              "small",
              "",
              (reasons.join(" + ") || "Start") +
                (ties > 1 ? " · " + ties + " tied predecessors" : "") +
                " · " +
                ns(end - start),
            ),
          );
          row.title = engines[t.tasks[op][0]] + " · " + ns(start) + " – " + ns(end);
          list.append(row);
        }
        return box(
          "",
          rule(
            "Chain",
            ns(p.ns) +
              " · " +
              p.links.length +
              " steps · " +
              p.ends.length +
              (p.ends.length === 1 ? " finisher" : " finishers"),
          ),
          ...p.pieces.flatMap((v, j) => (v ? [rule(engines[j], ns(v))] : [])),
          preview(list, 5),
          experiment(entries[i]),
        );
      }),
    ),
  );
  const space = node("select");
  space.setAttribute("aria-label", "Buffer space");
  for (const name of new Set(["UB", ...entries.flatMap((e) => e.model.peaks.map((p) => p.space))]))
    space.add(new Option(name, name));
  const peaks = section("Buffer peaks", () => {
    const body = box("");
    const draw = () => {
      const data = entries.map((e) => peakDetails(e.model, space.value));
      const length = Math.max(1, ...data.map((d) => d.curve.length));
      const height = Math.max(1, ...data.map((d) => d.peak));
      body.replaceChildren(
        columns(({ t }, i) => {
          const d = data[i],
            list = box("inspect-list");
          const chart = box("live-curve");
          chart.setAttribute("role", "img");
          chart.setAttribute("aria-label", "Live " + space.value + " by logical slot, peak " + bytes(d.peak));
          for (const [k, v] of d.curve.entries()) {
            const bar = node("span", k === d.slot ? "peak" : "");
            bar.title = "Slot " + (k + 1) + " · " + bytes(v);
            bar.style.width = 100 / length + "%";
            bar.style.height = (100 * v) / height + "%";
            chart.append(bar);
          }
          for (const b of d.buffers.sort((a, b) => b.bytes - a.bytes)) {
            const item = btn(b.name + "   " + bytes(b.bytes), () => focus(i, b.ops), "inspect-link");
            item.append(
              node(
                "small",
                "",
                "Lines " +
                  ranges([...b.lines].sort((a, b) => a - b)) +
                  " · Ops " +
                  ranges(b.ops.map((x) => x + 1)),
              ),
            );
            list.append(item);
          }
          return box(
            "",
            rule("Block peak", bytes(d.peak)),
            rule("Declared", bytes(d.allocated)),
            ...(space.value === "UB"
              ? [
                  rule(
                    "Grid max",
                    t.gridPeak === null ? "—" : bytes(t.gridPeak) + " · Blocks " + ranges(t.peakBlocks),
                  ),
                ]
              : []),
            chart,
            rule(
              "First peak",
              d.slot === null
                ? "—"
                : "Slot " + (d.slot + 1) + " of " + d.curve.length + " · " + d.slots.length + " at peak",
            ),
            rule("Live buffers", String(d.buffers.length)),
            preview(list, 8),
          );
        }),
      );
    };
    space.onchange = draw;
    draw();
    return box(
      "",
      space,
      note(
        "Live bytes by logical slot on shared scales. Each list shows the first peak. Select a buffer to locate its producer and readers. Slot numbers are local to each version. These estimates exclude allocator padding.",
      ),
      body,
    );
  });
  function openPeak(name: string) {
    space.value = name;
    peaks.open = true;
    space.dispatchEvent(new Event("change"));
    peaks.scrollIntoView({ block: "start" });
  }
  const scope = section(
    "Coverage & assumptions" +
      (entries.some((e) => e.model.f.source?.fallback?.length) ? " · whole-buffer fallback" : ""),
    () =>
      box(
        "",
        columns(({ model: m, t }) => {
          const c = coverage(m, t);
          return box(
            "",
            rule("Modeled blocks", c.covered + " / " + c.blocks + " · " + c.idleBlocks + " idle"),
            ...(c.stop ? [note(c.stop)] : []),
            rule("Group mapping", groupInfo(t)),
            rule("Other blocks", c.templates + " cost templates"),
            rule(
              "Grid max live UB",
              c.gridMaxLiveUBBytes === null ? "Unavailable" : bytes(c.gridMaxLiveUBBytes),
            ),
            rule("Pipeline sites", String(c.pipelines ?? "Unknown")),
            ...(c.stageOffsets.length
              ? [
                  rule("Stage offsets", ranges(c.stageOffsets)),
                  note(
                    "Logical wave = iteration + stage. Older iterations take precedence when waves tie. A wave has no fixed duration.",
                  ),
                ]
              : []),
            rule(
              "Byte partitions",
              c.splitAllocations === null ? "Unknown" : c.splitAllocations + " allocations split",
            ),
            rule(
              "Whole-buffer fallback",
              c.wholeBufferFallback === null ? "Unknown" : c.wholeBufferFallback.join(", ") || "None",
            ),
            ...(c.hf32 ? [rule("HF32", c.hf32 + " · timing uses FP32 costs")] : []),
            rule("Versioned buffers", String(c.versionedBuffers ?? "Unknown")),
            rule("Vector scopes", String(c.vectorScopes)),
            ...Object.entries(c.edges).map(([key, n]) => rule(key + " edges", String(n))),
          );
        }),
        note(
          "Only the selected block retains full operations and buffer lifetimes. Other blocks store costs and, for new reports, UB peaks. Active groups count assignments. Each group receives a fixed bandwidth share. GM hazards use whole buffers. Byte intervals are half-open. Unresolved local slices retain whole-buffer dependencies. Vector work is aggregated by scope. The model omits dispatch, caches, compiler reordering and hardware scheduling.",
        ),
      ),
  );
  const details = box(
    "inspect-stack",
    peaks,
    path,
    section("Sensitivity · ±20%", () => probes(entries)),
    scope,
  );
  return { toggle, details, openPeak };
}
