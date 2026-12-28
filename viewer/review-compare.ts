import { isCounters } from "../collector/counters.ts";
import { decode, limit } from "./trace.ts";
import { isFlow, type Flow } from "./flow.ts";
import { isTir, type Tir } from "./tir.ts";
import { reviewInput, type Review } from "./review.ts";

export type SavedReport = { trace: unknown; state?: unknown; baseline?: unknown; batch?: unknown };
export function readReport(bytes: Uint8Array, name: string): SavedReport {
  if (bytes.byteLength > limit) throw Error("F01 · File exceeds 64 MiB.");
  if (!/\.html?$/i.test(name)) return { trace: decode(bytes) };
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const tag = '<script id="data" type="application/json">';
  const start = text.indexOf(tag) + tag.length,
    stop = text.indexOf("</script>", start);
  if (start >= tag.length && stop > start) {
    const payload = decode(new TextEncoder().encode(text.slice(start, stop)));
    if (payload && typeof payload === "object" && "trace" in payload) return payload;
  }
  throw Error("Choose an offline operator or timeline report from Kernel Pipeline Lab.");
}
export function readOperator(bytes: Uint8Array, name: string) {
  const { trace } = readReport(bytes, name);
  if (/\.html?$/i.test(name) && !(isTir(trace) || isFlow(trace) || isCounters(trace)))
    throw Error("Choose an offline operator report from Kernel Pipeline Lab.");
  return trace;
}

export type Operator = Flow | Tir;

function contract(f: Operator, paired: boolean) {
  if (isTir(f)) {
    const gm = f.buffers
      .filter((b) => b.space === "GM")
      .map((b) => JSON.stringify([b.name, b.dtype, b.bytes]))
      .sort();
    return {
      format: f.format,
      kernel: f.kernel,
      launch: f.inputs,
      ...(f.source ? { chip: f.source.chip, mode: f.source.mode, parameters: f.source.parameters } : {}),
      block: f.block,
      blocks: f.blocks,
      vectors: f.sids,
      ...(paired
        ? { "tensor interface (names, shapes, dtypes, strides or controls)": f.source?.signature }
        : { globals: gm }),
    };
  }
  const path = f.extraction;
  return {
    format: f.format,
    kernel: f.kernel,
    context: f.context,
    tasks: f.tasks,
    rows: f.rows,
    iteration: path?.iteration,
    parameters: path?.parameters,
    conditions: path?.conditions.map((s) => s.replace(/^L\d+\s*·\s*/, "")),
  };
}

export function checkScope(raw: Operator, current: Operator) {
  const paired = !!(isTir(raw) && raw.source?.signature && isTir(current) && current.source?.signature);
  const a: Record<string, unknown> = contract(raw, paired),
    b: Record<string, unknown> = contract(current, paired);
  const different = Object.keys(b).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
  if (different.length)
    throw Error(
      "Q03 · Baseline differs in " + different.join(", ") + ". Use the same input and launch scope.",
    );
}

export function compareReview(current: Operator, r: Review, raw: unknown) {
  if (!isTir(raw) && !isFlow(raw)) throw Error("Choose an operator map or offline operator report.");
  const base = reviewInput(raw);
  checkScope(raw, current);
  const metric = (name: string, x: number, y: number, unit = "B") => ({
    name,
    baseline: x,
    current: y,
    delta: y - x,
    unit,
  });
  const version = (op: Operator) => op.origin + " · " + (op.revision?.slice(0, 10) ?? op.sha256.slice(0, 10));
  return {
    from: version(raw),
    to: version(current),
    baselineSource: raw.sha256,
    currentSource: current.sha256,
    metrics: [
      metric("GM reads", base.input, r.input),
      metric("GM writes", base.output, r.output),
      metric("Declared UB", base.ub.allocated, r.ub.allocated),
      metric("Peak live UB", base.ub.peak, r.ub.peak),
      metric("Operations", base.steps.length, r.steps.length, ""),
      metric("Longest chain", base.base.slots, r.base.slots, "slots"),
    ],
  };
}
export type Comparison = ReturnType<typeof compareReview>;
