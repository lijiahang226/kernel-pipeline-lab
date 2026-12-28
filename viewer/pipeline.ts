import { isInstruction, kindOf, recordRole, type PipeCapture } from "../collector/pipe.ts";
import { duration as total, internalGaps, intersect, union } from "./analysis.ts";
import type { Span } from "./trace.ts";

export const pipelineLimits = { overlapBelow: 30, gapsAtLeast: 20, waitsAtLeast: 20, spreadAtLeast: 25 };
const percent = (part: number, whole: number) => (part / whole) * 100;
type Lane = {
  recorded: Span[];
  move: Span[];
  compute: Span[];
  waits: Span[];
  events: Map<number, string>;
  longestWait?: {
    event: string;
    beginPs: number;
    endPs: number;
    durationPs: number;
    opcode: string;
    line?: number;
  };
};

function summarize(core: string, lane: Lane, durationPs?: number) {
  const compute = union(lane.compute);
  const transfer = union(lane.move);
  const computePs = total(compute);
  const transferPs = total(transfer);
  const overlapPs = computePs && transferPs ? total(intersect(compute, transfer)) : null;
  const gaps = internalGaps(compute);
  const gapPs = total(gaps);
  const gapTransferPs = total(intersect(gaps, transfer));
  const unrecorded = intersect(gaps, internalGaps(union(lane.recorded)));
  const longestGap = gaps.reduce<Span | undefined>(
    (longest, gap) => (!longest || gap[1] - gap[0] > longest[1] - longest[0] ? gap : longest),
    undefined,
  );
  const waitPs = total(union(lane.waits));
  return {
    core,
    role: core.endsWith(".cubecore") ? "Cube" : core.endsWith(".veccore0") ? "Vector 0" : "Vector 1",
    computePs: computePs || null,
    transferPs: transferPs || null,
    overlapPs,
    overlapPct: overlapPs === null ? null : percent(overlapPs, transferPs),
    computeCoveredPct: overlapPs === null ? null : percent(overlapPs, computePs),
    gapCount: computePs ? gaps.length : null,
    gapPs: computePs ? gapPs : null,
    gapTransferPs: computePs ? gapTransferPs : null,
    blankCount: computePs ? unrecorded.length : null,
    blankPs: computePs ? total(unrecorded) : null,
    gapPct: computePs ? percent(gapPs, computePs + gapPs) : null,
    longestGapPs: longestGap,
    waitCount: lane.waits.length || null,
    waitPs: waitPs || null,
    waitPct: waitPs && durationPs ? percent(waitPs, durationPs) : null,
    longestWait: lane.longestWait,
    firstCompute: compute.length ? lane.events.get(compute[0][0]) : undefined,
    afterGap: longestGap && lane.events.get(longestGap[1]),
  };
}

export function pipelineProfile(file: PipeCapture, window?: Span) {
  const lanes = new Map<string, Lane>();
  for (const [index, event] of file.records.entries()) {
    if (event.marker) continue;
    let lane = lanes.get(event.core);
    if (!lane) {
      lane = { recorded: [], move: [], compute: [], waits: [], events: new Map() };
      lanes.set(event.core, lane);
    }
    const a = window ? Math.max(event.begin, window[0]) : event.begin;
    const b = window ? Math.min(event.end, window[1]) : event.end;
    if (a >= b) continue;
    lane.recorded.push([a, b]);
    const step = recordRole(event);
    if (event.opcode?.startsWith("WAIT_")) {
      lane.waits.push([a, b]);
      if (!lane.longestWait || lane.longestWait.durationPs < b - a)
        lane.longestWait = {
          event: "p" + index,
          opcode: event.opcode,
          line: event.line,
          beginPs: a,
          endPs: b,
          durationPs: b - a,
        };
    } else if (step === "compute") {
      lane.compute.push([a, b]);
      lane.events.set(a, "p" + index);
    } else if (step === "load" || step === "store") lane.move.push([a, b]);
  }
  // A trace ending at the last observed record gives no kernel duration.
  const durationPs = file.durationPs && window ? window[1] - window[0] : file.durationPs;
  const rows = [...lanes].map(([core, lane]) => summarize(core, lane, durationPs));
  rows.sort((a, b) => a.role.localeCompare(b.role) || a.core.localeCompare(b.core, "en", { numeric: true }));
  const groups = [...new Set(rows.map((r) => r.role))].map((role) => {
    const same = rows.filter((r) => r.role === role);
    const valid = same.filter((r) => r.computePs !== null).sort((a, b) => a.computePs! - b.computePs!);
    const low = valid[0],
      high = valid.at(-1);
    return {
      role,
      sampled: same.length,
      measured: valid.length,
      minCore: low?.core,
      maxCore: high?.core,
      minPs: low?.computePs,
      maxPs: high?.computePs,
      spreadPct: high && valid.length > 1 ? percent(high.computePs! - low.computePs!, high.computePs!) : null,
    };
  });
  const paired = rows.filter((r) => r.overlapPct !== null);
  const computing = rows.filter((r) => r.computePs !== null);
  const waiting = rows.filter((r) => r.waitPs !== null);
  const limits = pipelineLimits;
  return {
    source: kindOf(file),
    sha256: file.sourceSha256,
    coverage: file.loss ? "partial" : "unknown",
    durationPs,
    windowPs: window,
    rows,
    groups,
    paired: paired.length,
    computing: computing.length,
    waiting: waiting.length,
    lowOverlap: paired.filter((r) => r.overlapPct! < limits.overlapBelow).length,
    highGaps: computing.filter((r) => r.gapPct! >= limits.gapsAtLeast).length,
    highWait:
      durationPs && isInstruction(file)
        ? waiting.filter((r) => r.waitPct! >= limits.waitsAtLeast).length
        : null,
    leastOverlap: paired.sort((a, b) => a.overlapPct! - b.overlapPct!).at(0),
    mostGaps: computing.sort((a, b) => b.gapPct! - a.gapPct!).at(0),
    mostWait: waiting.sort((a, b) => b.waitPs! - a.waitPs!).at(0),
    longestWait: waiting.sort((a, b) => b.longestWait!.durationPs - a.longestWait!.durationPs).at(0),
    widest: groups
      .filter((g) => g.spreadPct !== null)
      .sort((a, b) => b.spreadPct! - a.spreadPct!)
      .at(0),
  };
}
export type PipelineProfile = ReturnType<typeof pipelineProfile>;

export function pipelineBrief(p: PipelineProfile, core?: string) {
  const { rows, ...summary } = p;
  return {
    ...summary,
    sampled: rows.length,
    selected: rows.find((r) => r.core === core),
    thresholdsPercent: pipelineLimits,
    basis:
      "Observed only. Overlap / GM transfer. Internal gaps / compute span. gapTransferPs and blankPs count time inside gaps with GM transfers and without any recorded event, respectively. WAIT union / timed window. Spread = (max − min) / max compute time per role.",
  };
}
