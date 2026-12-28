import { parseTrace, limit, type Trace, type Task, type Edge } from "../viewer/trace.ts";

export interface PlanMeta {
  workload: Trace["workload"];
  build: string;
  variant: string;
  setting: string;
  context: string;
  steps?: string[];
  allTasksActive: true;
}

const pipes: Record<number, string> = {
  1: "MTE1",
  2: "MTE2",
  4: "MTE3",
  8: "Cube",
  16: "Vector",
  32: "Fixpipe",
  64: "Scalar",
};
const keys = [
  "num_stages",
  "num_tasks",
  "minimal_II",
  "start_times",
  "latencies",
  "iis",
  "resource_flags",
  "data_dependencies",
  "register_phase_dependencies",
  "resource_dependencies",
  "owner_exclusions",
  "manual_schedule",
  "manual_stages",
  "sorted_indices",
  "timestamp",
];
const int = (v: unknown, min = 0): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min;
function reject(field: string): never {
  throw Error(
    "F01 · schedule_info.json · Invalid or unsupported " + field + " (expected fixed-loop format).",
  );
}

export function expand(raw: unknown, meta: PlanMeta): Trace {
  if (!meta?.allTasksActive || meta.allTasksActive !== true || !int(meta.workload?.iterations, 1))
    throw Error("Confirm a fixed iteration count with all tasks active in every iteration.");
  if (!raw || typeof raw !== "object") reject("schedule");
  const data = raw as Record<string, unknown>;
  for (const key of keys) if (!Object.hasOwn(data, key)) reject(key);
  for (const key of Object.keys(data)) if (!keys.includes(key) && key !== "random_seed") reject(key);
  const n = data.num_tasks,
    ii = data.minimal_II,
    count = meta.workload.iterations;
  if (!int(n, 1) || n * count > 250000) reject("task count (maximum 250,000 expanded events)");
  if (
    !int(ii, 1) ||
    !int(data.num_stages, 1) ||
    typeof data.manual_schedule !== "boolean" ||
    typeof data.timestamp !== "number" ||
    (data.random_seed !== undefined && !int(data.random_seed))
  )
    reject("loop metadata");
  const vector = (k: string, min = 0): number[] => {
    const v = data[k];
    if (!Array.isArray(v) || v.length !== n || !v.every((x) => int(x, min))) reject(k);
    return v;
  };
  const starts = vector("start_times"),
    lat = vector("latencies", 1),
    flags = vector("resource_flags");
  const order = vector("sorted_indices");
  if (new Set(order).size !== n || order.some((v, i) => v >= n || (i > 0 && starts[v] < starts[order[i - 1]])))
    reject("sorted_indices");
  const stages = vector("manual_stages");
  if (vector("iis", 1).some((x, i) => x > lat[i])) reject("iis");
  if (flags.some((f) => f > 127)) reject("resource_flags");
  if (
    meta.steps !== undefined &&
    (!Array.isArray(meta.steps) ||
      meta.steps.length !== n ||
      !meta.steps.every((x) => typeof x === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(x)))
  )
    throw Error("Use exactly one valid step ID per task, in original task order.");
  const events: Task[] = [],
    edges: Edge[] = [];
  const id = (i: number, t: number) => `i${i}.t${t}`;
  let last = 0;
  for (let i = 0; i < count; i++) {
    for (let t = 0; t < n; t++) {
      const begin = starts[t] + i * ii,
        end = begin + lat[t];
      if (!int(end)) reject("expanded tick");
      const stage = Math.floor(starts[t] / ii);
      const marker = data.manual_schedule ? `.manual${stages[t]}` : "";
      events.push({
        id: id(i, t),
        iteration: i,
        begin,
        end,
        step: meta.steps?.[t] ?? "task" + t,
        core: "loop",
        pipe: pipes[flags[t]] ?? "mask" + flags[t],
        record: `t${t}.stage${stage}.i${i}` + marker,
      });
      last = Math.max(last, end);
    }
  }
  const tuples = (k: string, size: number) => {
    const deps = data[k];
    if (
      !Array.isArray(deps) ||
      !deps.every(
        (d) =>
          Array.isArray(d) &&
          d.length === size &&
          d.every(Number.isSafeInteger) &&
          int(d[0]) &&
          int(d[1]) &&
          d[0] < n &&
          d[1] < n,
      )
    )
      reject(k);
    return deps as number[][];
  };
  tuples("owner_exclusions", 4);
  tuples("resource_dependencies", 2);
  const phases = tuples("register_phase_dependencies", 4);
  const warnings = [
    "Model tasks share a logical loop. No physical core or slot mapping.",
    "Edges show resolvable directed data constraints only.",
  ];
  let skipped = 0;
  for (const [u, v, d, lag] of tuples("data_dependencies", 4)) {
    if (d < 0 || lag < 0) {
      skipped++;
      continue;
    }
    if (d >= count) continue;
    if (!int(starts[u] + lag) || starts[v] + d * ii < starts[u] + lag) reject("dependency timing");
    if (edges.length + count - d > 500000) reject("expanded dependency count");
    for (let i = 0; i < count - d; i++) {
      edges.push({
        from: id(i, u),
        to: id(i + d, v),
        basis: "declared",
        kind: lag >= lat[u] ? "ready" : "order",
      });
    }
  }
  if (skipped) warnings.push(`${skipped} unresolved distance or lag constraints omitted.`);
  if (phases.length) warnings.push("Register phase constraints are not event links.");
  if (!meta.steps) warnings.push("No task roles provided. Load and compute metrics are unavailable.");
  const trace = parseTrace({
    format: "kernel-pipeline/0.1",
    workload: meta.workload,
    runs: [
      {
        id: "A",
        variant: meta.variant,
        build: meta.build,
        evidence: "model",
        grain: "task",
        producer: "TileLang loop JSON / fixed-loop adapter 0.1",
        conditions: {
          target: "ascend",
          runtime: "z3-model",
          coreGroup: "loop",
          launch: "plan",
          context: meta.context,
          setting: meta.setting,
        },
        clock: { unit: "cycle", domain: "loop-model", window: [0, last] },
        coverage: { state: "complete", warnings },
        loopII: ii,
        events,
        edges,
      },
    ],
  });
  if (new TextEncoder().encode(JSON.stringify(trace)).length > limit) reject("expanded size");
  return trace;
}
