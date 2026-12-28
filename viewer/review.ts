import { analyze, type Analysis } from "./flow.ts";
import { analyzeTir, isTir, mapping } from "./tir.ts";
import { pipelineProfile, type PipelineProfile } from "./pipeline.ts";
import { ns, type PipeCapture } from "../collector/pipe.ts";
import { estimate, roughTime, type Rates } from "./estimate.ts";

type Mixed = ReturnType<typeof analyzeTir>;
type Model = Analysis | Mixed;
export type Destination = {
  view: "Dataflow" | "Buffers" | "Plan" | "Estimate" | "Activity" | "Instructions" | "Sync sites";
  label: string;
  op?: number;
  buffer?: string;
  core?: string;
  event?: string;
};
export type Finding = {
  group: "Check" | "Keep" | "Verify";
  title: string;
  metric: string;
  detail: string;
  note: string;
  links: Destination[];
};
export const findingLabels = { Check: "Signal", Keep: "Context", Verify: "Limit" };
export type Rotation = {
  id: string;
  name: string;
  space: string;
  bytes: number;
  slots: number;
  groups: { write: number; release: number[] }[];
};
const bytes = (n: number) => n.toLocaleString("en-US") + " B";
const time = (n: number) => ns(n) + " ns";
const link = (op: number, view: Destination["view"], label: string, buffer?: string): Destination => ({
  op,
  view,
  label,
  buffer,
});
const flow = (m: Model): m is Analysis => "ops" in m;
const number = (i: number) => String(i + 1).padStart(2, "0");
const distinct = <T>(a: T[]) => [...new Set(a)];
function rotations(m: Model) {
  const buffers: Rotation[] = flow(m)
    ? m.f.buffers.map((b) => ({
        id: b.id,
        name: b.id,
        space: "UB",
        bytes: b.bytes,
        slots: b.slots ?? 1,
        groups: [],
      }))
    : m.local.map((b) => ({ ...b, slots: 1, groups: [] }));
  const map = new Map(buffers.map((b) => [b.id, b.groups]));
  if (flow(m)) {
    for (const l of m.lives)
      map
        .get(l.buffer.id)!
        .push({ write: l.producer.index, release: [l.producer.index, ...l.readers.map((o) => o.index)] });
  } else {
    for (const v of m.values) {
      const entries = map.get(v.id)!;
      // An update consumes the previous version and holds its slot through the last reader.
      if (!m.f.steps[v.from].reads.includes(v.id)) entries.push({ write: v.from, release: [] });
      entries.at(-1)!.release = [v.from, ...v.readers];
    }
  }
  return buffers.filter((b) => b.groups.length > 1);
}

export function schedule(fixed: number[][], buffers: Rotation[], extra?: string, delta: 1 | -1 = 1) {
  const edges = fixed.map((row) => [...row]);
  for (const b of buffers) {
    const count = b.slots + (b.id === extra ? delta : 0);
    if (count < 1) throw Error("Invalid slot count");
    for (let i = count; i < b.groups.length; i++)
      edges[b.groups[i].write].push(...b.groups[i - count].release);
  }
  const issue: number[] = [],
    parent: number[] = [];
  let last = 0;
  for (const [i, row] of edges.entries()) {
    let from = -1;
    for (const dep of row) {
      if (dep >= i) throw Error("Non-forward plan edge");
      if (from === -1 || issue[dep] > issue[from]) from = dep;
    }
    parent.push(from);
    issue.push(from === -1 ? 0 : issue[from] + 1);
    if (issue[i] > issue[last]) last = i;
  }
  const chain: number[] = [];
  for (let i = last; i >= 0; i = parent[i]) chain.push(i);
  return { issue, slots: issue[last] + 1, chain: chain.reverse() };
}

function experiment(m: Model) {
  const buffers = rotations(m),
    base = schedule(m.fixed, buffers);
  const original = flow(m) ? m.ops.map((o) => o.start) : m.issues;
  if (base.issue.some((v, i) => original[i] !== v))
    throw Error("Review does not reproduce the original schedule.");
  const trials = buffers
    .flatMap((b) => {
      const deltas: (1 | -1)[] = [];
      if (b.groups.length > b.slots) deltas.push(1);
      if (b.slots > 1) deltas.push(-1);
      return deltas.map((delta) => {
        const trial = schedule(m.fixed, buffers, b.id, delta);
        const first = b.groups.find((g) => trial.issue[g.write] !== base.issue[g.write])?.write;
        return {
          id: b.id,
          name: b.name,
          space: b.space,
          bytes: b.bytes,
          slots: b.slots,
          delta,
          end: trial.slots,
          focus: first ?? b.groups[Math.min(b.groups.length - 1, b.slots + Math.min(0, delta))].write,
          changed: first !== undefined,
          chain: trial.chain,
        };
      });
    })
    .sort(
      (a, b) =>
        a.end - b.end ||
        a.delta - b.delta ||
        Number(b.changed) - Number(a.changed) ||
        a.delta * (a.bytes - b.bytes),
    );
  return { base, trials };
}

function activity(file: PipeCapture, profile: PipelineProfile, checks: Finding[]) {
  const pairs = profile.rows
    .filter((r) => r.overlapPs !== null)
    .map((r) => ({ core: r.core, transfer: r.transferPs!, compute: r.computePs!, overlap: r.overlapPs! }))
    .sort((a, b) => a.overlap - b.overlap);
  const lo = pairs[0],
    hi = pairs.at(-1);
  if (!lo || !hi) {
    checks.push({
      group: "Verify",
      title: "Missing paired activity",
      metric: "No pair",
      detail: "No sampled subcore has both compute and GM transfer intervals.",
      note: "Overlap is undefined when either stream is missing from a subcore.",
      links: [],
    });
  } else {
    const open = (core: string): Destination => ({ view: "Activity", label: core, core });
    const zero = pairs.filter((p) => !p.overlap).length;
    checks.push({
      group: zero ? "Check" : "Keep",
      title: zero
        ? "No recorded overlap on " + zero + " of " + pairs.length + " subcores"
        : "Transfer overlaps compute",
      metric: lo.overlap === hi.overlap ? time(hi.overlap) : ns(lo.overlap) + "–" + time(hi.overlap),
      detail:
        pairs.length +
        " subcores with both streams. Each value intersects the MTE2 / MTE3 union with compute on that subcore. " +
        (file.loss ? "Profiler reported data loss." : "Coverage is unknown."),
      note:
        profile.rows.length -
        pairs.length +
        " subcores lack a paired stream. Work per subcore and missing events can affect this range.",
      links: distinct([lo.core, hi.core]).map(open),
    });
  }
  return pairs;
}

function waits(m: Analysis, checks: Finding[]) {
  const f = m.f.capture!;
  let longest = -1,
    max = -1,
    count = 0;
  for (const [i, r] of f.records.entries()) {
    if (!r.opcode?.startsWith("WAIT_")) continue;
    count++;
    if (r.end - r.begin > max) {
      max = r.end - r.begin;
      longest = i;
    }
  }
  if (longest < 0) return;
  const r = f.records[longest],
    guard = m.f.guards.find((g) => g.line === r.line);
  const target = guard
    ? guard.kind === "drain"
      ? guard.from
      : guard.to
    : m.f.steps.find((s) => s.line === r.line)?.id;
  const op = m.ops.find((o) => o.step.id === target)?.index;
  const title = guard ? "Longest recorded wait · " + guard.kind + " at L" + r.line : "Longest recorded wait";
  const links: Destination[] = [
    { view: "Instructions", label: "Wait record", core: r.core, event: "p" + longest, op },
  ];
  if (op !== undefined) links.push(link(op, "Plan", "Guard context"));
  checks.push({
    group: "Check",
    title,
    metric: time(max),
    detail:
      r.opcode +
      " on " +
      r.core +
      (r.line ? " · generated L" + r.line : "") +
      ". Longest of " +
      count +
      " recorded waits. " +
      (f.loss ? "Partial capture. " : "Coverage unknown. ") +
      (guard?.note ?? ""),
    note: "The wait may protect a producer or a final reader. Its duration alone cannot establish recoverable time.",
    links,
  });
}

function mixedChecks(m: Mixed, checks: Finding[]) {
  const f = m.f,
    ops = f.steps;
  const copies = ops.flatMap((s, i) => (s.kind === "copy" ? [i] : []));
  const handoffs = copies.filter((i) => ops[i].bridge);
  const readName = (i: number) => m.buffers.get(ops[i].reads[0])!.name;
  if (m.repeated.size) {
    const hits = [...m.repeated].sort(([a], [b]) => ops[b].bytes! - ops[a].bytes!);
    const [to, from] = hits[0];
    checks.push({
      group: "Check",
      title: "Same GM slice loaded again",
      metric: bytes(hits.reduce((n, [j]) => n + ops[j].bytes!, 0)),
      detail:
        hits.length +
        " repeated requests. The largest reads " +
        readName(to) +
        " again without a recorded write to the same GM object.",
      note: "Only exact matches count. Aliases and the cost of keeping the first value live are outside this count.",
      links: [
        link(from, "Dataflow", "Earlier read"),
        link(to, "Dataflow", "Repeat"),
        link(from, "Buffers", "Lifetime", ops[from].writes[0]),
      ],
    });
  }
  // Only classify a staged output when both SIMD and the Cube transfer are direct sole producers.
  const staged = copies
    .flatMap((i) => {
      const out = ops[i],
        dest = m.buffers.get(out.writes[0])!;
      if (out.pipe !== "MTE3" || dest.space !== "GM" || m.incoming[i].length !== 1) return [];
      const cast = m.incoming[i][0].from,
        v = ops[cast];
      if (
        v.kind !== "simd" ||
        m.incoming[cast].length !== 1 ||
        v.writes.length !== 1 ||
        v.vectors!.length !== f.sids
      )
        return [];
      const upstream = m.incoming[cast][0].from;
      if (ops[upstream].bridge !== "Cube → Vector") return [];
      const buffer = m.buffers.get(out.reads[0])!;
      const tile = buffer.bytes * f.sids;
      const direct = copies.find((j) => ops[j].pipe === "FIXP" && ops[j].writes[0] === dest.id);
      if (!Number.isSafeInteger(tile) || out.dual || out.bytes! >= tile) return [];
      return [{ i, cast, upstream, direct, dest, tile, requested: out.bytes! }];
    })
    .sort((a, b) => a.requested / a.tile - b.requested / b.tile);
  if (staged.length) {
    const { i, cast, upstream, direct, dest, tile, requested } = staged[0];
    const links = [
      link(upstream, "Plan", "Cube → Vector"),
      link(cast, "Dataflow", "SIMD"),
      link(i, "Dataflow", "Store"),
    ];
    if (direct !== undefined) links.push(link(direct, "Plan", "Direct store"));
    checks.push({
      group: "Check",
      title: "Partial write through Vector to " + dest.name,
      metric: bytes(requested) + " / " + bytes(tile),
      detail:
        "The MTE3 store writes " +
        ((100 * requested) / tile).toFixed(1) +
        "% of the declared source buffer across the Vector lanes. " +
        (direct !== undefined
          ? "A FIXP store also reaches this output."
          : "The result first passes from Cube through SIMD."),
      note: "A tail tile or layout conversion can explain a partial store. The fraction measures buffer coverage.",
      links,
    });
  }
  if (m.overlap) {
    const reads = copies.filter((i) => ops[i].overlap).sort((a, b) => ops[b].overlap! - ops[a].overlap!);
    checks.push({
      group: "Check",
      title: "Vector lanes read overlapping slices",
      metric: bytes(m.overlap),
      detail:
        reads.length +
        " requests to " +
        distinct(reads.map(readName)).join(", ") +
        ". The largest intersection is " +
        bytes(ops[reads[0]].overlap!) +
        " on " +
        readName(reads[0]) +
        ".",
      note: "Both lanes may require the shared bytes, for example at a broadcast or tile boundary.",
      links: reads.map((i) => link(i, "Dataflow", number(i) + " " + ops[i].title)),
    });
  }
  const shared = handoffs
    .flatMap((i) => m.outgoing[i])
    .filter((l) => l.readers.length > 1)
    .sort((a, b) => b.readers.length - a.readers.length);
  if (shared.length) {
    const v = shared[0],
      name = m.buffers.get(v.id)!.name;
    checks.push({
      group: "Keep",
      title: "One handoff feeds multiple operations",
      metric: v.readers.length + " readers",
      detail:
        name +
        " is transferred once and read by " +
        v.readers.length +
        " operations before the next overwrite.",
      note: "Reader counts refer to the same value version within the modeled block.",
      links: [link(v.from, "Dataflow", "Handoff"), link(v.from, "Buffers", name, v.id)],
    });
  }
  const dead = m.values.filter((v) => !v.readers.length && ops[v.from].kind === "copy");
  if (dead.length) {
    const v = dead[0];
    checks.push({
      group: "Check",
      title: "Copied values with no visible reader",
      metric: dead.length + " writes",
      detail: "The first copy writes " + m.buffers.get(v.id)!.name + " with no modeled use on this path.",
      note: "Unmodeled aliases or compiler side effects can hide a use.",
      links: dead.map((d) => link(d.from, "Buffers", number(d.from) + " " + m.buffers.get(d.id)!.name, d.id)),
    });
  }
  if (f.sites.length)
    checks.push({
      group: "Verify",
      title: "Cross-core wait costs are unknown",
      metric: f.sites.filter((s) => s.op === "wait").length + " sites",
      detail:
        "Generated code includes all branches. Channel numbers can be reused. No dynamic wait is paired to these sites.",
      note: "A static site count has no execution frequency or elapsed time.",
      links: [{ view: "Sync sites", label: "Sync sites" }],
    });
}

function flowChecks(m: Analysis, checks: Finding[]) {
  const index = (id: string) => m.ops.find((o) => o.step.id === id)!.index;
  if (m.repeated.length) {
    const bytesAgain = m.repeated.reduce(
      (n, [, list]) => n + (list.length - 1) * list[0].bytes! * (list[0].once ? 1 : m.f.rows),
      0,
    );
    checks.push({
      group: "Check",
      title: "Repeated MTE2 input",
      metric: bytes(bytesAgain),
      detail:
        "Multiple loads declare the same region and byte count in " +
        m.repeated.length +
        " input groups across this task.",
      note: "The count covers requests after the first in each group. The map cannot prove the input stayed unchanged.",
      links: m.repeated.flatMap(([, steps]) => steps.map((s) => link(index(s.id), "Dataflow", s.title))),
    });
  }
  if (m.saved)
    checks.push({
      group: "Keep",
      title: "Inputs loaded once across iterations",
      metric: bytes(m.saved),
      detail:
        "Fewer requested bytes per task than reloading these inputs on each of " + m.f.rows + " iterations.",
      note: "The reference assumes a new request per iteration. Physical HBM traffic may differ.",
      links: m.shared.map((s) => link(index(s.id), "Dataflow", s.title)),
    });
  const multi = m.lives.find(
    (l) =>
      l.producer.step.pipe === "MTE2" &&
      !l.producer.step.once &&
      l.readers.length > 1 &&
      !l.readers.some((r) => r.step.updates?.includes(l.buffer.id)),
  );
  if (multi)
    checks.push({
      group: "Keep",
      title: "One load serves multiple readers",
      metric: multi.readers.length + " readers",
      detail:
        multi.buffer.id +
        " stays live through its final reader. The map shows the consumers and their dependencies.",
      note: "The modeled lifetime ends after the last reader. Actual reader durations are unknown.",
      links: [
        link(multi.producer.index, "Dataflow", "Producer"),
        link(multi.producer.index, "Buffers", multi.buffer.id, multi.buffer.id),
      ],
    });
  if (m.f.extraction?.conditions.length)
    checks.push({
      group: "Verify",
      title: "Only the active branch is modeled",
      metric: m.f.extraction.conditions.length + " guards",
      detail: m.f.extraction.conditions.join(" · "),
      note: "Inactive branches and other boundary conditions are outside this analysis.",
      links: [],
    });
}

export function review(m: Model, timing?: Partial<Rates>) {
  const f = m.f,
    checks: Finding[] = [];
  const { base, trials } = experiment(m);
  const steps = flow(m)
    ? m.ops.map((o) => ({ name: o.step.title, pipe: o.step.pipe, line: o.step.python, iteration: o.row + 1 }))
    : m.f.steps.map((s) => ({ name: s.title, pipe: s.pipe, line: s.line, iteration: undefined }));
  const input = flow(m) ? m.input : m.read,
    output = flow(m) ? m.output : m.write;
  const ub = flow(m)
    ? { peak: m.peak, allocated: m.f.buffers.reduce((sum, b) => sum + b.bytes * (b.slots ?? 1), 0) }
    : (m.peaks.find((p) => p.space === "UB") ?? { peak: 0, allocated: 0 });
  const scope = flow(m)
    ? (m.f.extraction ? "Per active block" : "Per task") + " · " + m.f.rows + " iterations"
    : "Block " + m.f.block + " / " + m.f.blocks + " · " + mapping(m.f);
  const instruction = flow(m) ? m.f.capture : undefined;
  if (flow(m) && instruction) waits(m, checks);
  if (flow(m)) flowChecks(m, checks);
  else mixedChecks(m, checks);
  const best = trials.find((t) => t.delta === 1);
  const lean = trials.find((t) => t.delta === -1 && t.end === base.slots);
  if (lean)
    checks.push({
      group: "Check",
      title: lean.name + " · same plan length with one fewer slot",
      metric: "−" + bytes(lean.bytes),
      detail:
        "The plan still takes " +
        lean.end +
        " logical slots with " +
        (lean.slots - 1) +
        " copies of this buffer. The reduction counts declared storage, before alignment.",
      note: "This storage estimate excludes alignment, event pairing and measured overlap.",
      links: [link(lean.focus, "Buffers", lean.name, lean.id), link(lean.focus, "Plan", "Reuse point")],
    });
  if (best && best.end < base.slots) {
    checks.push({
      group: "Check",
      title: best.name + " · shorter plan with one extra slot",
      metric: base.slots + " → " + best.end + " slots",
      detail:
        "Rotating " +
        best.name +
        " through " +
        (best.slots + 1) +
        " buffers shortens the unit-cost plan. Extra " +
        best.space +
        " storage costs " +
        bytes(best.bytes) +
        (best.space === "UB" ? " per Vector." : " per Cube."),
      note: "The model omits hardware capacity, alignment, event pairing and resource contention.",
      links: [
        link(best.focus, "Buffers", best.name, best.id),
        link(best.focus, "Plan", "First earlier issue"),
      ],
    });
  }
  const pipeline = {
    activity: f.activity && pipelineProfile(f.activity),
    instructions: instruction && pipelineProfile(instruction),
  };
  const pairs = f.activity && pipeline.activity ? activity(f.activity, pipeline.activity, checks) : [];
  if (!flow(m) && m.f.source?.grid) {
    const { plan, full, activeCount, width, activeSpread } = estimate(m, timing);
    const pct = (x: number | null) => (x === null ? "—" : x.toFixed(1) + "%");
    checks.push({
      group: "Keep",
      title: "Source timing estimate",
      metric: roughTime(plan.end),
      detail: [
        "GM overlap " + pct(plan.overall.overlapPct),
        "Compute gaps " + pct(plan.overall.gapPct),
        "Dependency wait " + roughTime(plan.wait),
        "Grid time " + roughTime(full),
        "Active groups " + (activeCount ?? "—") + " / " + width,
        "Active group spread " + pct(activeSpread),
      ].join(" · "),
      note:
        "Headline time covers block " +
        m.f.block +
        ". Group spread uses groups with work. Dependency delays may overlap other work.",
      links: [
        link(plan.wait ? plan.longest : base.chain[0], "Estimate", plan.wait ? "Longest delay" : "Timeline"),
      ],
    });
  } else if (!f.activity)
    checks.push({
      group: "Verify",
      title: "Measured overlap unavailable",
      metric: "No activity",
      detail: "Issue slots describe precedence. Equal slot costs ignore engine latency and contention.",
      note: "No matching device activity intervals are attached to this plan.",
      links: [link(base.chain[0], "Plan", "Plan")],
    });
  const order = { Check: 0, Keep: 1, Verify: 2 };
  checks.sort((a, b) => order[a.group] - order[b.group]);
  const coverage = (c: PipeCapture) => (c.loss ? "partial" : "coverage unknown");
  const evidence =
    [
      f.activity ? "Activity · " + coverage(f.activity) : "",
      instruction ? "Instructions · " + coverage(instruction) : "",
    ]
      .filter(Boolean)
      .join("   /   ") || (!flow(m) && m.f.source?.grid ? "Source estimate" : "Static model only");
  return { name: f.name, scope, evidence, input, output, ub, steps, base, trials, pairs, checks, pipeline };
}
export type Review = ReturnType<typeof review>;
export function reviewInput(raw: unknown) {
  return review(isTir(raw) ? analyzeTir(raw) : analyze(raw));
}
