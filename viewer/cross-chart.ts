import type { CrossResult } from "../collector/cross-source.ts";
import { crossPath, blockWork, compareScope } from "../collector/cross-analysis.ts";
import { chipLabel, hasSpecs } from "../collector/source-settings.ts";
import { box, btn, chartRow, node, plot, stat, tickRow } from "./widgets.ts";

type Step = CrossResult["steps"][number];
export const time = (ns: number) =>
  ns >= 1000 ? (ns / 1000).toFixed(2) + " µs" : Number(ns.toFixed(1)) + " ns";
export const pct = (v: number | null) => (v === null ? "—" : v.toFixed(1) + "%");
const number = (v: number) => v.toLocaleString("en-US");
const label = (s: Step) => s.queue + " · " + s.label + " · " + (s.path ? s.path + " " : "") + "L" + s.line;
export const savings = (base: number, t: number) => (base ? ((base - t) * 100) / base : null);
export const signed = (x: number, fmt: (n: number) => string = time) =>
  (x > 1e-8 ? "+" : x < -1e-8 ? "−" : "") + fmt(Math.abs(x));
export function rows(title: string[], items: string[][]) {
  const table = node("table", "cross-table");
  const head = table.createTHead().insertRow();
  for (const col of title) head.append(node("th", "", col));
  const body = table.createTBody();
  for (const cols of items) {
    const row = body.insertRow();
    for (const [i, col] of cols.entries()) {
      const cell = row.insertCell();
      cell.dataset.title = title[i];
      cell.textContent = col;
    }
  }
  return box("cross-scroll", table);
}
function summary(r: CrossResult) {
  return box(
    "flow-stats",
    stat("Block span", time(r.elapsed), number(r.steps.length) + " events"),
    stat("Transfer overlap", pct(r.overlapPct), time(r.overlap) + " of " + time(r.movement)),
    stat("Compute bubbles", pct(r.bubblePct), time(r.bubble) + " between bursts"),
    stat("Cross-core wait", time(r.crossWait), time(r.crossBubble) + " during bubbles"),
  );
}
function comparison(a: CrossResult, b: CrossResult, match: boolean) {
  const stats: string[][] = [];
  const add = (
    name: string,
    before: number | null,
    after: number | null,
    fmt: (n: number) => string = time,
    delta = fmt,
  ) => {
    stats.push([
      name,
      before === null ? "—" : fmt(before),
      after === null ? "—" : fmt(after),
      !match || before === null || after === null ? "—" : signed(after - before, delta),
    ]);
  };
  const pp = (v: number) => v.toFixed(1) + " pp";
  add("Block span", a.elapsed, b.elapsed);
  add("Transfer overlap", a.overlapPct, b.overlapPct, pct, pp);
  add("Compute bubbles", a.bubblePct, b.bubblePct, pct, pp);
  add("Cross-core wait", a.crossWait, b.crossWait);
  add("Wait during bubbles", a.crossBubble, b.crossBubble);
  const work = [blockWork(a), blockWork(b)];
  add("HBM bytes", work[0].hbm, work[1].hbm, number);
  add("Local bytes", work[0].local, work[1].local, number);
  return box(
    "cross-compare",
    ...(!match
      ? [
          node(
            "p",
            "cross-warning",
            "Different block counts. Block deltas are hidden. Use Grid to compare complete launches.",
          ),
        ]
      : []),
    rows(["Selected block", "Before", "After", "After − before"], stats),
  );
}
export function timeline(r: CrossResult, other?: CrossResult) {
  const match = other ? compareScope(r, other) : true;
  const plans = other ? [r, other] : [r],
    axis = Math.max(1, ...plans.map((m) => m.elapsed));
  const path = plans.map(crossPath);
  const name = (i: number) => (other ? (i ? "After · " : "Before · ") : "");
  const graph = box("flow-chart cross-chart"),
    info = box("structure-detail");
  const groups = new Map<string, Step[][]>();
  const picks = plans.map(() => new Map<number, HTMLButtonElement>());
  const waits = plans
    .flatMap((m, i) => m.steps.filter((s) => s.kind === "wait" && s.cross).map((s) => ({ s, i })))
    .sort((a, b) => b.s.stall - a.s.stall);
  const choice = node("select");
  choice.setAttribute("aria-label", "Cross-core waits by duration");
  choice.add(new Option("Cross-core waits · longest first", ""));
  for (const { s, i } of waits)
    choice.add(new Option(name(i) + time(s.stall) + " · " + label(s), i + "/" + s.id));
  const select = (i: number, s: Step) => {
    const m = plans[i],
      p = path[i];
    choice.value = s.kind === "wait" && s.cross ? i + "/" + s.id : "";
    for (const mark of graph.querySelectorAll(".selected,.sender"))
      mark.classList.remove("selected", "sender");
    picks[i].get(s.id)?.classList.add("selected");
    const start = s.stall ? s.ready : s.start;
    const desc = [
      time(start) + " – " + time(s.end),
      time(s.end - start) + (s.kind === "wait" ? " blocked" : ""),
      "Slack " + time(p.slack[s.id]),
    ];
    if (p.slack[s.id] === 0) desc.push("Critical");
    if (s.stall) desc.push(time(p.covered[s.id]) + " overlaps compute or transfer");
    const round = m.links.find((t) => t.cross && (t.wait === s.id || t.send === s.id))?.round;
    if (round) desc.push("Round " + round);
    if (s.work) desc.push(number(s.work) + (s.kind === "gm" || s.kind === "move" ? " bytes" : " work units"));
    info.replaceChildren(node("b", "", name(i) + label(s)), node("code", "", desc.join("   ·   ")));
    const related = new Set<number>();
    function link(id: number, reason: string) {
      if (related.has(id)) return;
      related.add(id);
      const peer = m.steps[id];
      picks[i].get(id)?.classList.add("sender");
      info.append(btn(reason + " · " + label(peer) + " at " + time(peer.end), () => select(i, peer)));
    }
    if (s.kind === "set") for (const l of m.links) if (l.send === s.id) link(l.wait, "Releases");
    for (const id of s.signals)
      link(id, p.tight[s.id].some((e) => e.from === id) ? "Driving signal" : "From");
    for (const edge of p.tight[s.id]) link(edge.from, "Driven by " + edge.reason);
  };
  choice.onchange = () => {
    if (!choice.value) return;
    const [i, id] = choice.value.split("/").map(Number);
    select(i, plans[i].steps[id]);
  };
  graph.append(
    tickRow("Elapsed", axis, axis > 1000 ? "µs" : "ns", (x) =>
      String(+(x / (axis > 1000 ? 1000 : 1)).toFixed(2)),
    ),
  );
  plans.forEach((m, i) => {
    const gaps = box("flow-track compute-gaps");
    for (const [a, b] of m.gaps) {
      const mark = node("span");
      plot(mark, a, b, axis);
      mark.title = time(b - a) + " between compute intervals";
      gaps.append(mark);
    }
    graph.append(chartRow(name(i) + "Gaps", String(m.gaps.length), gaps));
    for (const s of m.steps) {
      if (!groups.has(s.queue))
        groups.set(
          s.queue,
          plans.map(() => []),
        );
      groups.get(s.queue)![i].push(s);
    }
  });
  for (const queue of [...groups.keys()].sort()) {
    groups.get(queue)!.forEach((items, i) => {
      const row = box("flow-track");
      for (const s of items) {
        if (s.end === s.ready && !s.cross) continue;
        const tone =
          s.kind === "set"
            ? "signal"
            : s.kind === "wait"
              ? s.cross
                ? "blocked"
                : "local"
              : s.kind === "gm" || s.kind === "move"
                ? "copy"
                : s.kind === "scalar"
                  ? "control"
                  : "compute";
        const mark = btn("", () => select(i, s), "flow-op " + tone);
        const start = s.stall ? s.ready : s.start;
        mark.title =
          name(i) + label(s) + " · " + time(s.end - start) + " · Slack " + time(path[i].slack[s.id]);
        mark.classList.toggle("critical", path[i].slack[s.id] === 0);
        mark.setAttribute("aria-label", mark.title);
        picks[i].set(s.id, mark);
        plot(mark, start, s.end, axis);
        row.append(mark);
      }
      graph.append(chartRow(queue, other ? (i ? "After" : "Before") : "", row));
    });
  }
  if (other) graph.classList.add("cross-double");
  if (waits.length) select(waits[0].i, waits[0].s);
  else if (r.steps.length) select(0, r.steps.find((s) => s.work > 0) ?? r.steps[0]);
  else if (other?.steps.length) select(1, other.steps[0]);
  else info.append(node("b", "", "No timed operations in this block."));
  const legend = box("cross-legend");
  for (const [key, title] of [
    ["compute", "Compute"],
    ["copy", "Transfer"],
    ["blocked", "Cross wait"],
    ["local", "Local wait"],
    ["signal", "Signal"],
    ["control", "Scalar"],
  ])
    legend.append(node("span", key, title));
  const toggle = btn(
    "Critical path",
    () => {
      const on = graph.classList.toggle("cross-critical");
      toggle.setAttribute("aria-pressed", String(on));
      chain.hidden = !on;
    },
    "border",
    false,
  );
  const chain = box("cross-chain");
  chain.hidden = true;
  chain.append(
    node(
      "p",
      "hint",
      "Highlighted events have zero slack under the current queue order. Each list follows one tied path. Wait bars show a blocked pipe, not additional execution time.",
    ),
  );
  plans.forEach((m, i) => {
    const p = path[i],
      selectOp = node("select");
    selectOp.setAttribute("aria-label", name(i) + "Critical chain");
    selectOp.add(new Option("Trace " + p.chain.length + " events · " + time(p.handoff) + " handoff", ""));
    for (const id of p.chain)
      selectOp.add(new Option(time(m.steps[id].start) + " · " + label(m.steps[id]), String(id)));
    selectOp.onchange = () => {
      if (selectOp.value) select(i, m.steps[Number(selectOp.value)]);
    };
    chain.append(
      box(
        "structure-top",
        node("b", "", name(i) + time(m.elapsed)),
        selectOp,
        node(
          "span",
          "hint",
          time(p.masked) + " of " + time(m.crossWait) + " cross wait overlaps compute or transfer.",
        ),
      ),
    );
  });
  const workers = rows(
    ["Worker", "Compute", "Transfer", "Overlap", "Bubbles", "Flag wait"],
    plans.flatMap((m, i) =>
      [{ core: "Block", ...m }, ...m.workers].map((w) => [
        name(i) + w.core,
        time(w.compute),
        time(w.movement),
        pct(w.overlapPct),
        time(w.bubble) + " · " + pct(w.bubblePct),
        time(w.wait),
      ]),
    ),
  );
  const notes = node("details", "cross-notes");
  notes.append(
    node("summary", "", "Model & definitions"),
    node(
      "p",
      "hint",
      "Block values merge simultaneous intervals. Overlap is the fraction of transfer time covered by computation. Bubbles are gaps between compute bursts. Flag wait includes local waits. Waits can overlap other work. Slack measures how long an event can be delayed without changing the block finish with queue order held fixed.",
    ),
    node(
      "p",
      "hint",
      "Per-pipe FIFO order, shared HBM budget per group, " +
        r.rates.sync +
        " ns per cross-core handoff and " +
        r.rates.issue +
        " ns issue cost. Reused flags match by occurrence. Shared IDs join or broadcast across participating workers. Vector work is aggregated by scope. No compiler scheduling, numerical execution, cache or launch overhead.",
    ),
  );
  const head = box("structure-top", legend, toggle);
  if (waits.length) head.append(choice);
  const assumptions = plans.flatMap((m, i) => (m.scenarios.length ? [name(i) + m.scenarios.join(", ")] : []));
  return box(
    "cross-result",
    node(
      "p",
      "structure-caption",
      (hasSpecs(r.chip) ? "Source estimate" : "Illustrative rates") +
        " · " +
        chipLabel(r.chip) +
        " · Block " +
        r.block +
        " (zero-based) · " +
        plans
          .map(
            (m, i) =>
              name(i) + m.blocks + " blocks / " + m.links.filter((l) => l.cross).length + " cross-core links",
          )
          .join(" · "),
    ),
    ...(assumptions.length
      ? [
          node(
            "p",
            "cross-warning",
            "Illustrative branch controls · " +
              assumptions.join(" / ") +
              ". Check the assumed values under Shape & branch controls before interpreting the estimate.",
          ),
        ]
      : []),
    other ? comparison(r, other, match) : summary(r),
    head,
    chain,
    info,
    box("cross-scroll", graph),
    workers,
    notes,
  );
}
