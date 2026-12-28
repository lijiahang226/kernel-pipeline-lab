import type { Span } from "./trace.ts";

export type Constraint = { from: number; lag: number; reason: string };
export function timingMargin(spans: Span[], order: number[], incoming: Constraint[][], finish: number) {
  const tolerance = Math.max(1e-8, finish * Number.EPSILON * 128);
  const latestEnd = spans.map(() => finish),
    slack = spans.map(() => 0);
  const tight = incoming.map(() => [] as Constraint[]);
  // The order includes resource reservations. A signal imposes a release time,
  // so its propagation delay is an edge weight, not a second wait operation.
  for (let j = order.length - 1; j >= 0; j--) {
    const i = order[j],
      [start, end] = spans[i];
    const margin = latestEnd[i] - end;
    if (margin < -tolerance) throw Error("Inconsistent schedule at operation " + i);
    slack[i] = margin <= tolerance ? 0 : margin;
    for (const edge of incoming[i]) {
      const { from, lag } = edge;
      latestEnd[from] = Math.min(latestEnd[from], start + slack[i] - lag);
      if (Math.abs(spans[from][1] + lag - start) <= tolerance) tight[i].push(edge);
    }
  }
  return { slack, tight };
}
