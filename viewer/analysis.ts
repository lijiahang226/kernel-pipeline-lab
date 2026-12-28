import type { Run, Span, Task } from "./trace.ts";

export function union(spans: Span[]): Span[] {
  const merged: Span[] = [];
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else if (start < end) merged.push([start, end]);
  }
  return merged;
}
export function intersect(a: Span[], b: Span[]) {
  const result: Span[] = [];
  let i = 0,
    j = 0;
  while (i < a.length && j < b.length) {
    const start = Math.max(a[i][0], b[j][0]),
      end = Math.min(a[i][1], b[j][1]);
    if (start < end) result.push([start, end]);
    if (a[i][1] < b[j][1]) i++;
    else j++;
  }
  return result;
}
export const duration = (spans: Span[]) => spans.reduce((s, [a, b]) => s + (b - a), 0);
export const internalGaps = (merged: Span[]): Span[] =>
  merged.slice(1).map(([start], i) => [merged[i][1], start]);
export const inWindow = (e: Task, w: Span) => e.begin < w[1] && e.end > w[0];
export function measure(run: Run, events: Task[], window: Span) {
  const visible = events.filter((e) => inWindow(e, window));
  const clip = (e: Task): Span => [Math.max(e.begin, window[0]), Math.min(e.end, window[1])];
  const spans = (step: string) => union(visible.filter((e) => e.step === step).map(clip));
  const known = (step: string) => events.some((e) => e.step === step);
  const load = spans("load"),
    compute = spans("compute"),
    all = union(visible.filter((e) => run.clock.unit !== "ps" || e.pipe !== "MARK").map(clip));
  const complete = run.coverage.state === "complete";
  const observed = (n: number) => (complete || n > 0 ? n : null);
  const active = known("compute") ? observed(duration(compute)) : null;
  const holes: Span[] = complete ? internalGaps(compute) : [];
  const blocks = intersect(load, compute);
  const overlap = known("load") && known("compute") ? observed(duration(blocks)) : null;
  const metrics = {
    span: all.length ? all.at(-1)![1] - all[0][0] : null,
    ii: run.loopII ?? null,
    active,
    gap: complete && compute.length ? duration(holes) : null,
    overlap,
    ratio: complete && overlap !== null && load.length ? (overlap / duration(load)) * 100 : null,
    busy: events.length ? observed(duration(all)) : null,
    share: complete && active !== null ? (active / (window[1] - window[0])) * 100 : null,
  };
  return { visible, metrics, holes, blocks, window };
}
export type Measures = ReturnType<typeof measure>;

export function differences(a: Run, b: Run, windowA = a.clock.window, windowB = b.clock.window) {
  const fields: string[] = [];
  for (const key of ["evidence", "grain", "producer"] as const) if (a[key] !== b[key]) fields.push(key);
  for (const key of ["target", "runtime", "coreGroup", "context"] as const)
    if (a.conditions[key] !== b.conditions[key]) fields.push("conditions." + key);
  for (const key of ["unit", "domain"] as const) if (a.clock[key] !== b.clock[key]) fields.push("clock." + key);
  if (windowA[0] !== windowB[0] || windowA[1] !== windowB[1]) fields.push("window");
  if ([a, b].some((r) => r.coverage.state !== "complete")) fields.push("coverage");
  return fields;
}

export function uniqueMatch(event: Task, candidates: Task[]): Task | undefined {
  if (event.iteration === undefined) return;
  const matches = candidates.filter(
    (t) => t.iteration === event.iteration && t.step === event.step && t.core === event.core,
  );
  return matches.length === 1 ? matches[0] : undefined;
}
