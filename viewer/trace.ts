import schema from "../spec/trace.schema.json" with { type: "json" };

export type Span = [number, number];
export interface Task {
  id: string;
  record: string;
  core: string;
  pipe: string;
  step: string;
  begin: number;
  end: number;
  iteration?: number;
  slot?: string;
  opcode?: string;
  site?: number;
  location?: { level: "dsl" | "ir" | "generated"; module: string; line: number; basis: "direct" | "candidate" };
}
export interface Edge {
  from: string;
  to: string;
  kind: "order" | "ready" | "reuse" | "sync";
  basis: "declared" | "observed" | "inferred";
}
export interface Run {
  id: string;
  variant: string;
  evidence: "synthetic" | "model" | "simulation" | "device";
  grain: "task" | "pipe" | "instruction";
  producer: string;
  build: string;
  artifactSha256?: string;
  sourceSha256?: string;
  conditions: Record<"target" | "runtime" | "coreGroup" | "context" | "launch" | "setting", string>;
  clock: { unit: "cycle" | "ns" | "ps"; domain: string; window: Span };
  coverage: { state: "complete" | "partial" | "unknown"; warnings: string[] };
  loopII?: number;
  events: Task[];
  edges: Edge[];
}
export interface Trace {
  format: "kernel-pipeline/0.1";
  workload: {
    kernel: string;
    shape: number[];
    dtype: string;
    logicalInput: string;
    variable: string;
    iterations: number;
  };
  runs: Run[];
}
export const limit = 64 * 1024 * 1024;
export const maxTick = Number.MAX_SAFE_INTEGER;

export class DecimalTick {
  text: string;
  constructor(text: string) {
    this.text = text;
  }
}

export function decode(bytes: Uint8Array): unknown {
  if (bytes.length > limit) throw Error("F01 · Limit exceeded. Export a smaller window (64 MiB maximum).");
  let input: string;
  try {
    input = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw Error("F01 · Expected a UTF-8 JSON file.");
  }
  // JSON.parse alone loses duplicate keys and rounds fractional ticks.
  const tokens =
    /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?|true|false|null|[{}\[\]:,]/y;
  const ws = /[ \n\t\r]*/y;
  let pos = 0;
  function next(path: string) {
    ws.lastIndex = pos;
    ws.exec(input);
    pos = tokens.lastIndex = ws.lastIndex;
    const match = tokens.exec(input);
    if (!match) throw Error(`F01 · ${path} · Invalid JSON at character ${pos}.`);
    pos = tokens.lastIndex;
    return match[0];
  }
  function value(path: string, depth: number, t: string): unknown {
    if (depth > 12) throw Error("F01 · Input nesting exceeds the trace format.");
    const fail = () => Error(`F01 · ${path} · Invalid JSON near character ${pos}.`);
    if (t === "{") {
      const obj: Record<string, unknown> = Object.create(null);
      let key = next(path);
      if (key === "}") return obj;
      for (;;) {
        if (key[0] !== '"' || key.length > 640) throw fail();
        const k = JSON.parse(key);
        if (Object.hasOwn(obj, k)) throw Error(`F01 · ${path}.${k} · Duplicate key.`);
        if (next(path) !== ":") throw fail();
        obj[k] = value(path + "." + k, depth + 1, next(path));
        const sep = next(path);
        if (sep === "}") return obj;
        if (sep !== ",") throw fail();
        key = next(path);
      }
    }
    if (t === "[") {
      const list: unknown[] = [];
      let el = next(path);
      if (el === "]") return list;
      for (;;) {
        if (list.length >= 2_000_000) throw Error("F01 · Array exceeds the trace limit.");
        list.push(value(`${path}[${list.length}]`, depth + 1, el));
        const sep = next(path);
        if (sep === "]") return list;
        if (sep !== ",") throw fail();
        el = next(path);
      }
    }
    if (t === "null" || t === "true" || t === "false" || t[0] === '"') return JSON.parse(t);
    if (t.length === 1 && !/\d/.test(t)) throw fail();
    if (path.startsWith("$.traceEvents[") && /^\$\.traceEvents\[\d+\]\.(ts|dur)$/.test(path))
      return new DecimalTick(t);
    if (!Number.isFinite(+t) || (path !== "$.timestamp" && !/^-?\d+$/.test(t))) {
      throw Error(`F01 · ${path} · Use integer notation for trace fields.`);
    }
    return +t;
  }
  const result = value("$", 0, next("$"));
  if (input.slice(pos).trim()) throw Error("F01 · Unexpected trailing data.");
  return result;
}

type Rule = {
  type?: string;
  pattern?: string;
  enum?: unknown[];
  const?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  $ref?: string;
  required?: string[];
  properties?: Record<string, Rule>;
  additionalProperties?: boolean;
  items?: Rule;
  allOf?: { if: Rule; then: Rule }[];
  not?: Rule;
};
const patterns = new Map<string, RegExp>();

// Interpret only the keywords in the bundled 0.1 schema. No schemas or references come from the file.
export function check(rule: Rule, x: unknown, path: string): void {
  if (rule.$ref) return check(schema.$defs[rule.$ref.slice(8) as keyof typeof schema.$defs], x, path);
  const fail = (why: string): never => {
    throw Error(`F01 · ${path} · ${why}`);
  };
  if (rule.const !== undefined && rule.const !== x) fail("Expected " + rule.const);
  if (rule.enum && !rule.enum.includes(x)) fail("Expected " + rule.enum.join(" / "));
  if (rule.type === "string") {
    if (typeof x !== "string") return fail("Expected a string.");
    if (rule.pattern) {
      if (!patterns.has(rule.pattern)) patterns.set(rule.pattern, new RegExp(rule.pattern));
      if (!patterns.get(rule.pattern)!.test(x)) fail("Invalid identifier or digest.");
    } else {
      const size = Array.from(x).length;
      if (size < rule.minLength! || size > rule.maxLength! || !x.trim()) fail("Invalid label length.");
    }
  }
  if (
    rule.type === "integer" &&
    (typeof x !== "number" || !Number.isSafeInteger(x) || x < rule.minimum! || x > rule.maximum!)
  )
    fail("Expected a safe integer ≥ " + rule.minimum);
  if (rule.type === "array" || rule.minItems !== undefined) {
    if (!Array.isArray(x)) return fail("Expected an array.");
    if (x.length < rule.minItems! || x.length > (rule.maxItems ?? Infinity)) fail("Invalid array length.");
    if (rule.items) x.forEach((v, i) => check(rule.items!, v, `${path}[${i}]`));
  }
  if (rule.type === "object" || rule.properties || rule.required) {
    if (!x || typeof x !== "object" || Array.isArray(x)) return fail("Expected an object.");
    const obj = x as Record<string, unknown>;
    for (const k of rule.required ?? []) if (!Object.hasOwn(obj, k)) fail("Missing field " + k);
    for (const k of Object.keys(obj)) {
      if (rule.properties && Object.hasOwn(rule.properties, k))
        check(rule.properties[k], obj[k], path + "." + k);
      else if (rule.additionalProperties === false) fail("Unexpected field " + k);
    }
    for (const branch of rule.allOf ?? []) {
      try {
        check(branch.if, x, path);
      } catch {
        continue;
      }
      check(branch.then, x, path);
    }
  }
  if (rule.not) {
    try {
      check(rule.not, x, path);
    } catch {
      return;
    }
    fail("Forbidden field " + rule.not.required?.join(", "));
  }
}

export function parseTrace(input: unknown): Trace {
  check(schema, input, "$");
  const trace = input as Trace;
  if (trace.runs.length === 2 && trace.runs[0].id === trace.runs[1].id)
    throw Error("F02 · $.runs[1].id · Duplicate run ID.");
  return trace;
}

export function addTo<K, V>(map: Map<K, V[]>, key: K, item: V) {
  if (map.has(key)) map.get(key)!.push(item);
  else map.set(key, [item]);
}

export function indexRun(run: Run, count: number) {
  const byId = new Map<string, Task>(),
    cores = new Map<string, Task[]>();
  const incoming = new Map<string, Edge[]>(),
    outgoing = new Map<string, Edge[]>();
  const degree = new Map<string, number>();
  const [start, stop] = run.clock.window;
  const issues: string[] = [];
  if (start >= stop || (run.loopII && run.clock.unit !== "cycle"))
    throw Error(`F03 · ${run.id}.clock · Expected a positive window and cycle units for loopII.`);
  for (const [i, e] of run.events.entries()) {
    const field = `${run.id}.events[${i}]`;
    if (byId.has(e.id)) throw Error(`F02 · ${field}.id · Duplicate event ${e.id}.`);
    if (e.end <= e.begin) throw Error(`F03 · ${field}.end · Must be later than begin.`);
    if (e.iteration !== undefined && e.iteration >= count)
      throw Error(`F05 · ${field}.iteration · Outside the workload for record ${e.record}.`);
    byId.set(e.id, e);
    addTo(cores, e.core, e);
  }
  for (const [i, edge] of run.edges.entries()) {
    const a = byId.get(edge.from),
      b = byId.get(edge.to);
    if (!a || !b || a === b)
      throw Error(`F02 · ${run.id}.edges[${i}] · Invalid endpoints ${edge.from} → ${edge.to}.`);
    addTo(incoming, b.id, edge);
    addTo(outgoing, a.id, edge);
    if (edge.basis === "inferred") continue;
    if ((edge.kind === "order" ? a.begin : a.end) > b.begin && !issues.length)
      issues.push(`F04 · ${run.id}.edges[${i}] · Timing conflict between ${a.id} and ${b.id}.`);
    degree.set(b.id, (degree.get(b.id) ?? 0) + 1);
  }
  const queue = run.events.filter((e) => !degree.has(e.id));
  for (const event of queue) {
    for (const edge of outgoing.get(event.id) ?? []) {
      if (edge.basis === "inferred") continue;
      const n = degree.get(edge.to)! - 1;
      degree.set(edge.to, n);
      if (!n) queue.push(byId.get(edge.to)!);
    }
  }
  if (queue.length !== byId.size) issues.push(`F04 · ${run.id} · Dependency cycle.`);
  if (issues.length) {
    incoming.clear();
    outgoing.clear();
  }
  for (const events of cores.values()) events.sort((a, b) => a.begin - b.begin || a.end - b.end);
  return { run, byId, cores, incoming, outgoing, issues };
}
export type RunIndex = ReturnType<typeof indexRun>;

export function validate(input: unknown) {
  const trace = parseTrace(input);
  const indexes = trace.runs.map((r) => indexRun(r, trace.workload.iterations));
  return { trace, indexes };
}

export function pair(first: Trace, second: Trace): Trace {
  if (first.runs.length !== 1 || second.runs.length !== 1) throw Error("Select two single-run files.");
  for (const field of Object.keys(first.workload) as (keyof Trace["workload"])[]) {
    if (JSON.stringify(first.workload[field]) !== JSON.stringify(second.workload[field]))
      throw Error(`Q03 · workload.${field} differs. Open the files separately.`);
  }
  const a = first.runs[0],
    b = second.runs[0];
  return { ...first, runs: [a, a.id === b.id ? { ...b, id: a.id === "B" ? "A" : "B" } : b] };
}
