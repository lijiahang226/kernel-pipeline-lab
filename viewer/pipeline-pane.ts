import { ns } from "../collector/pipe.ts";
import { pipelineLimits as limits, type PipelineProfile } from "./pipeline.ts";
import type { Destination, Review } from "./review.ts";
import { box, btn, node } from "./widgets.ts";

const pct = (x?: number | null) => (x == null ? "—" : x.toFixed(1) + "%");
const time = (x?: number | null) => (x == null ? "—" : ns(x) + " ns");
type Row = PipelineProfile["rows"][number];
type Open = (dest: Destination) => void;

function jump(p: PipelineProfile, row: Row, go: Open, event?: string) {
  const view = p.source === "PipeTimeline" ? "Activity" : "Instructions";
  return () => go({ view, core: row.core, event, label: row.core });
}

function breakdown(p: PipelineProfile, go: Open) {
  const wrap = node("details", "pipe-breakdown");
  const instructions = p.source === "InstrTimeline";
  const source = instructions ? "Instructions" : "Activity";
  wrap.append(
    node(
      "summary",
      "",
      source +
        " · " +
        p.rows.length +
        " subcores · " +
        (p.durationPs ? time(p.durationPs) : "Duration unknown") +
        (p.coverage === "partial" ? " · Data loss reported" : " · Coverage unknown"),
    ),
  );
  const t = node("table");
  const tr = node("tr");
  for (const label of [
    "Subcore",
    "Compute",
    "GM transfer",
    "Overlap",
    "% of GM",
    "% of compute",
    "Gaps",
    "Gap share",
    "Longest gap",
    "GM in gaps",
    "Blank in gaps",
    ...(instructions ? ["WAITs", "WAIT union", "Share", "Longest WAIT"] : []),
  ])
    tr.append(node("th", "", label));
  t.append(tr);
  const add = (tr: HTMLElement, text: string, flag = false) =>
    tr.append(node("td", flag ? "signal" : "", text));
  const link = (tr: HTMLElement, label: string, row: Row, event?: string) => {
    const cell = node("td");
    cell.append(btn(label, jump(p, row, go, event)));
    tr.append(cell);
  };
  for (const row of p.rows) {
    const tr = node("tr");
    link(tr, row.core, row, row.firstCompute ?? row.longestWait?.event);
    add(tr, time(row.computePs));
    add(tr, time(row.transferPs));
    add(tr, time(row.overlapPs));
    add(tr, pct(row.overlapPct), row.overlapPct !== null && row.overlapPct < limits.overlapBelow);
    add(tr, pct(row.computeCoveredPct));
    add(tr, row.gapCount === null ? "—" : row.gapCount + " · " + time(row.gapPs));
    add(tr, pct(row.gapPct), (row.gapPct ?? 0) >= limits.gapsAtLeast);
    const gap = row.longestGapPs;
    if (gap) link(tr, time(gap[1] - gap[0]), row, row.afterGap);
    else add(tr, "—");
    add(tr, time(row.gapTransferPs));
    add(tr, time(row.blankPs));
    if (instructions) {
      add(tr, String(row.waitCount ?? "—"));
      add(tr, time(row.waitPs));
      add(tr, pct(row.waitPct), (row.waitPct ?? 0) >= limits.waitsAtLeast);
      if (row.longestWait) link(tr, time(row.longestWait.durationPs), row, row.longestWait.event);
      else add(tr, "—");
    }
    t.append(tr);
  }
  wrap.append(box("pipe-overflow", t));
  for (const g of p.groups) {
    const basis = g.role + " · " + g.measured + "/" + g.sampled + " with compute";
    const range =
      g.spreadPct === null
        ? "Insufficient peers"
        : g.minCore +
          " " +
          time(g.minPs) +
          " – " +
          g.maxCore +
          " " +
          time(g.maxPs) +
          " · spread " +
          pct(g.spreadPct);
    wrap.append(node("p", "", basis + " · " + range));
  }
  return wrap;
}

export function pipelinePane(profiles: Review["pipeline"], go: Open) {
  const { activity, instructions } = profiles;
  const main = (activity ?? instructions)!;
  const root = box("pipeline-profile");
  const head = box("profile-head", node("h2", "", "Recorded pipeline"));
  const method = node("details", "profile-method");
  method.append(
    node("summary", "", "Definitions and thresholds"),
    node(
      "p",
      "",
      "Overlap below " +
        limits.overlapBelow +
        "% · Share of MTE2 ∪ MTE3 time concurrent with compute on the same subcore. The table also reports the intersection as a share of compute time.",
    ),
    node(
      "p",
      "",
      "Gaps at least " +
        limits.gapsAtLeast +
        "% · Time between merged compute intervals divided by the first-to-last compute span. Transfers or other work may run in these gaps.",
    ),
    node(
      "p",
      "",
      "Waits at least " +
        limits.waitsAtLeast +
        "% · Union of WAIT_* instructions divided by the timed window on one subcore. Waits may overlap useful work.",
    ),
    node(
      "p",
      "",
      "Spread at least " +
        limits.spreadAtLeast +
        "% · (max − min) / max recorded compute time within Cube, Vector 0 or Vector 1. Missing compute is excluded. Work assignment may differ.",
    ),
    node(
      "p",
      "",
      "Amber marks reference thresholds. Missing records can change every estimate. A dash means insufficient evidence. Subcore links open the timeline. Gap links select the next compute interval.",
    ),
  );
  head.append(node("span", "", "Sampled subcores · gaps may include unrecorded work"));
  const strip = box("pipeline-strip");
  function metric(title: string, value: string, detail: string, signal: boolean, open?: () => void) {
    const item = open ? btn("", open, "profile-item") : box("profile-item");
    if (signal) item.classList.add("signal");
    item.append(node("span", "", title), node("strong", "", value), node("small", "", detail));
    strip.append(item);
  }
  const o = main.leastOverlap,
    g = main.mostGaps,
    w = instructions?.mostWait,
    b = main.widest;
  const busy = main.rows.find((r) => r.core === b?.maxCore);
  metric(
    "Lowest transfer overlap",
    pct(o?.overlapPct),
    o ? o.core + " · " + main.lowOverlap + "/" + main.paired + " low" : "Needs movement and compute",
    main.lowOverlap > 0,
    o && jump(main, o, go, o.firstCompute),
  );
  metric(
    "Largest compute gap share",
    pct(g?.gapPct),
    g ? g.core + " · " + g.gapCount + " gaps · " + time(g.gapPs) : "No recorded compute",
    main.highGaps > 0,
    g && jump(main, g, go, g.afterGap ?? g.firstCompute),
  );
  metric(
    "Most time in WAIT",
    time(w?.waitPs),
    w
      ? w.core + " · " + (w.waitPct === null ? "Duration unknown" : pct(w.waitPct) + " of window")
      : instructions
        ? "No WAIT_* records"
        : "Needs InstrTimeline",
    !!instructions?.highWait,
    w && jump(instructions!, w, go, w.longestWait?.event),
  );
  metric(
    "Largest core time spread",
    pct(b?.spreadPct),
    b ? b.role + " · " + time(b.minPs) + " – " + time(b.maxPs) : "Needs same-role peers",
    (b?.spreadPct ?? 0) >= limits.spreadAtLeast,
    busy && jump(main, busy, go, busy.firstCompute),
  );
  root.append(head, strip);
  if (g?.gapCount)
    root.append(
      node(
        "p",
        "",
        g.core +
          " · Of " +
          time(g.gapPs) +
          " between compute intervals, " +
          time(g.gapTransferPs) +
          " overlapped GM transfers. " +
          time(g.blankPs) +
          " had no recorded activity on this subcore.",
      ),
    );
  if (activity && instructions)
    root.append(
      node(
        "p",
        "",
        "Independent launches · WAIT uses InstrTimeline. Overlap, gaps and spread use PipeTimeline.",
      ),
    );
  else if (instructions)
    root.append(
      node(
        "p",
        "",
        "Selected instructions only · MMAD, VF and VF_SIMT for compute, recognized GM moves for transfer.",
      ),
    );
  if (activity) root.append(breakdown(activity, go));
  if (instructions) root.append(breakdown(instructions, go));
  root.append(method);
  return root;
}
