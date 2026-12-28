import { duration, intersect, internalGaps, union } from "../viewer/analysis.ts";
import type { Span } from "../viewer/trace.ts";
import type { Rates } from "../viewer/estimate.ts";

export type CrossSite = {
  core: string;
  pipe: string;
  label: string;
  line: number;
  path: string;
  kind: "gm" | "move" | "cube" | "vector" | "scalar" | "set" | "wait" | "barrier";
  work: number;
  flag?: string;
  cross?: boolean;
  after?: number[];
};
export type CrossLink = { send: number; wait: number; channel: string; round: number; cross: boolean };
type Streams = Map<string, number[]>;
function pairFlags(sites: CrossSite[]) {
  const queues = new Map<string, { producers: Streams; consumers: Streams }>();
  const links: CrossLink[] = [];
  for (const [i, site] of sites.entries()) {
    if (site.kind !== "set" && site.kind !== "wait") continue;
    if (!site.flag) throw Error("Missing flag identifier at L" + site.line);
    const side = site.core === "Cube" ? "C" : "V";
    const direction = site.kind === "set" ? side : side === "C" ? "V" : "C";
    const key = (site.cross ? "Cross " + direction + " · " : site.core + " · ") + site.flag;
    if (!queues.has(key)) queues.set(key, { producers: new Map(), consumers: new Map() });
    const q = queues.get(key)!;
    const streams = site.kind === "set" ? q.producers : q.consumers;
    if (!streams.has(site.core)) streams.set(site.core, []);
    streams.get(site.core)!.push(i);
  }
  for (const [key, { producers, consumers }] of queues) {
    const sends = [...producers.values()],
      waits = [...consumers.values()];
    if (!sends.length)
      throw Error(
        "Unmatched wait at L" +
          sites[waits[0][0]].line +
          " · " +
          key +
          ". Check the active branch and flag ID.",
      );
    if (!waits.length)
      throw Error(
        "Unmatched set at L" +
          sites[sends[0][0]].line +
          " · " +
          key +
          ". Check the active branch and flag ID.",
      );
    const rounds = sends[0].length;
    if ([...sends, ...waits].some((s) => s.length !== rounds))
      throw Error(
        "Unequal signal counts for " +
          key +
          " · set " +
          sends.map((s) => s.length).join("/") +
          " · wait " +
          waits.map((s) => s.length).join("/") +
          ".",
      );
    // Reused IDs advance per participating core. Shared IDs join sends or broadcast to several consumers.
    for (let j = 0; j < rounds; j++)
      for (const a of sends)
        for (const b of waits)
          links.push({ send: a[j], wait: b[j], channel: key, round: j + 1, cross: !!sites[a[j]].cross });
  }
  return links;
}
function aggregates(spans: Span[], moves: Span[], waits: Span[]) {
  const active = union(spans),
    transfer = union(moves);
  const gaps = internalGaps(active);
  const compute = duration(active),
    movement = duration(transfer),
    overlap = duration(intersect(active, transfer)),
    bubble = duration(gaps);
  return {
    compute,
    movement,
    overlap,
    overlapPct: compute && movement ? (100 * overlap) / movement : null,
    bubble,
    bubblePct: compute ? (100 * bubble) / (compute + bubble) : null,
    wait: duration(union(waits)),
    gaps,
  };
}
export function scheduleCross(
  sites: CrossSite[],
  r: Rates,
  options: { allowIdle?: boolean; volume?: number } = {},
) {
  if ((!sites.length && !options.allowIdle) || sites.length > 8192)
    throw Error("Select a block with 1–8,192 events.");
  const links = pairFlags(sites);
  const steps = sites.map((s, i) => ({
    ...s,
    id: i,
    queue: s.core + " · " + s.pipe,
    ready: 0,
    start: 0,
    end: 0,
    stall: 0,
    previousGM: -1,
    deps: new Set<number>(s.after),
    signals: [] as number[],
  }));
  const last = new Map<string, number>(),
    gates = new Map<string, number>();
  for (const s of steps) {
    if (!Number.isSafeInteger(s.work) || s.work < 0) throw Error("Invalid work count at L" + s.line);
    const prev = last.get(s.queue),
      gate = gates.get(s.core);
    if (prev !== undefined) s.deps.add(prev);
    if (gate !== undefined) s.deps.add(gate);
    if (s.kind === "barrier") {
      for (const id of last.values()) if (steps[id].core === s.core) s.deps.add(id);
      gates.set(s.core, s.id);
    } else if (s.pipe === "S" && s.kind === "wait") gates.set(s.core, s.id);
    last.set(s.queue, s.id);
  }
  for (const link of links) steps[link.wait].signals.push(link.send);
  const next = steps.map(() => [] as number[]),
    remaining = steps.map((s) => {
      const all = new Set([...s.deps, ...s.signals]);
      for (const id of all) {
        if (!next[id]) throw Error("Unknown producer at L" + s.line);
        next[id].push(s.id);
      }
      return all.size;
    });
  const ready: number[] = [];
  const release = (id: number) => {
    const s = steps[id];
    for (const prev of s.deps) s.ready = Math.max(s.ready, steps[prev].end);
    s.start = s.ready;
    for (const prev of s.signals) s.start = Math.max(s.start, steps[prev].end + (s.cross ? r.sync : 0));
    s.stall = s.start - s.ready;
    ready.push(id);
  };
  remaining.forEach((n, i) => {
    if (!n) release(i);
  });
  const cube = (r.cube * 1000 * r.cubeUse) / 100 / r.cores,
    vector = (r.vector * 1000 * r.vectorUse) / 100 / (r.cores * 2) / 2;
  const gm = (r.hbm * r.gmUse) / 100 / r.cores;
  const order: number[] = [];
  let previousGM = -1,
    memory = 0,
    elapsed = 0;
  const earliest = (id: number) => Math.max(steps[id].start, steps[id].kind === "gm" ? memory : 0);
  while (ready.length) {
    let first = 0;
    for (let i = 1; i < ready.length; i++) if (earliest(ready[i]) < earliest(ready[first])) first = i;
    const id = ready.splice(first, 1)[0],
      s = steps[id];
    s.start = earliest(id);
    order.push(id);
    const rate = s.kind === "gm" ? gm : s.kind === "cube" ? cube : s.kind === "vector" ? vector : r.local;
    const scale = s.kind === "gm" || s.kind === "move" ? (options.volume ?? 1) : 1;
    const cost = s.kind === "scalar" ? r.issue : s.work ? r.issue + (s.work * scale) / rate : 0;
    s.end = s.start + cost;
    if (s.kind === "gm") {
      s.previousGM = previousGM;
      previousGM = s.id;
      memory = s.end;
    }
    elapsed = Math.max(elapsed, s.end);
    for (const out of next[id]) if (--remaining[out] === 0) release(out);
  }
  const blocked = steps.filter((s) => remaining[s.id] && s.kind === "wait");
  if (remaining.some(Boolean)) {
    const s = blocked[0] ?? steps[remaining.findIndex(Boolean)];
    throw Error(
      "Cyclic dependency at " + s.core + " L" + s.line + " · " + (s.flag ?? s.label) + ". No valid schedule.",
    );
  }
  if (!elapsed && !options.allowIdle) throw Error("The selected block has no timed work.");
  const interval = (s: (typeof steps)[number]): Span => [s.start, s.end];
  const stalled = (s: (typeof steps)[number]): Span => [s.ready, s.start];
  const metrics = (items: typeof steps) =>
    aggregates(
      items.filter((s) => s.kind === "cube" || s.kind === "vector").map(interval),
      items.filter((s) => s.kind === "gm" || s.kind === "move").map(interval),
      items.filter((s) => s.stall > 0).map(stalled),
    );
  const workers = [...new Set(steps.map((s) => s.core))].map((core) => ({
    core,
    ...metrics(steps.filter((s) => s.core === core)),
  }));
  const crossSpans = union(steps.filter((s) => s.cross && s.stall > 0).map(stalled));
  const total = metrics(steps);
  const crossWait = duration(crossSpans),
    crossBubble = duration(intersect(crossSpans, total.gaps));
  return {
    order,
    steps: steps.map((s) => ({ ...s, deps: [...s.deps] })),
    links,
    elapsed,
    crossWait,
    crossBubble,
    workers,
    ...total,
  };
}
export type CrossPlan = ReturnType<typeof scheduleCross>;
