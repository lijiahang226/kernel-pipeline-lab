import { maxShapes, type Batch, type ShapeRow, type Pair } from "../collector/shapes.ts";
import { analyzeTir, isTir } from "./tir.ts";
import { compareSource, type Metric } from "./source-compare.ts";
import { checkScope } from "./review-compare.ts";
import { ratesFor, type Rates } from "./estimate.ts";

export function saveBatch(batch: Batch) {
  const { columns, index, rows } = batch;
  return { columns, index, rows: rows.map((row, i) => (i === index ? null : row)) };
}
function invalid(): never {
  throw Error("Invalid shape batch. Check the selected row, kernel, source versions, chip and block.");
}

function inputsOf(pair: Pair, columns: string[]) {
  const values = JSON.parse(pair.after.source!.parameters);
  if (
    !values ||
    typeof values !== "object" ||
    Array.isArray(values) ||
    columns.some((k) => !Object.hasOwn(values, k)) ||
    !Object.values(values).every(
      (v) =>
        typeof v === "string" ||
        Number.isSafeInteger(v) ||
        (Array.isArray(v) && v.every(Number.isSafeInteger)),
    )
  )
    invalid();
  return values as Record<string, string | number | number[]>;
}
export function restoreBatch(raw: unknown, after: unknown, before: unknown): Batch | undefined {
  if (raw === undefined) return;
  if (!raw || typeof raw !== "object" || !isTir(after) || !isTir(before)) invalid();
  const { columns, index, rows } = raw as Batch;
  if (
    !Array.isArray(columns) ||
    !columns.length ||
    columns.length > 256 ||
    columns.some((k) => typeof k !== "string" || !k || k.length > 16384) ||
    new Set(columns).size !== columns.length ||
    !Array.isArray(rows) ||
    rows.length > maxShapes ||
    !Number.isInteger(index) ||
    rows[index] !== null
  )
    invalid();
  const checked = rows.map((saved, i): ShapeRow => {
    const row = i === index ? { before, after } : saved;
    if (!row || typeof row !== "object") invalid();
    if ("error" in row) {
      if (
        typeof row.error !== "string" ||
        row.error.length > 512 ||
        typeof row.label !== "string" ||
        row.label.length > 256
      )
        invalid();
      return { error: row.error, label: row.label };
    }
    const a = analyzeTir(row.before).f,
      b = analyzeTir(row.after).f;
    if (
      !a.source?.grid ||
      !b.source?.grid ||
      a.sha256 !== before.sha256 ||
      b.sha256 !== after.sha256 ||
      b.kernel !== after.kernel ||
      b.block !== after.block ||
      b.source.chip !== after.source?.chip ||
      b.source.mode !== after.source?.mode
    )
      invalid();
    checkScope(a, b);
    inputsOf(row, columns);
    return { before: a, after: b };
  });
  return { columns, index, rows: checked };
}

export const overview = [
  "Grid time",
  "GM overlap",
  "Compute gaps",
  "Dependency wait",
  "Active group spread",
  "Peak live UB",
];
const briefMetrics = [
  ...overview,
  "Group capacity",
  "Active group share",
  "Block time",
  "Active groups",
  "Grid max live UB",
  "Grid coverage",
];
export type SummaryRow =
  | { label: string; error: string }
  | {
      label: string;
      inputs: ReturnType<typeof inputsOf>;
      blocks: number;
      metrics: Metric[];
      flags: string[];
      groups: { slowest: number[]; peakBlocks: number[] }[];
    };
type Ready = Extract<SummaryRow, { metrics: Metric[] }>;
const metric = (row: Ready, name: string) => row.metrics.find((m) => m.name === name);
function mark(rows: SummaryRow[], columns: string[]) {
  const axis = columns.find((k) => rows.some((r) => "inputs" in r && typeof r.inputs[k] === "number"));
  const cohorts = new Map<string, Map<number, Ready[]>>();
  for (const row of rows) {
    if ("error" in row) continue;
    const grid = metric(row, "Grid time")!,
      block = metric(row, "Block time")!;
    if (grid.delta === null) row.flags.push("Partial grid");
    else if (grid.delta > 0) row.flags.push("Grid time increased");
    if (grid.changePct !== null && block.changePct !== null) {
      if (grid.changePct * block.changePct < 0) row.flags.push("Grid and block move in opposite directions");
      else if (Math.abs(grid.changePct - block.changePct) >= 5)
        row.flags.push("Grid and block changes differ by ≥5 pp");
    }
    if ((metric(row, "Peak live UB")?.delta ?? 0) > 0) row.flags.push("Block UB peak increased");
    const share = metric(row, "Active group share")?.after;
    if (share != null && share < 100) row.flags.push("After uses " + share.toFixed(1) + "% of groups");
    if (!axis) continue;
    const x = row.inputs[axis];
    if (typeof x !== "number") continue;
    const conditions = Object.keys(row.inputs)
      .sort()
      .filter((k) => k !== axis)
      .map((k) => {
        const v = row.inputs[k];
        return [
          k,
          /^tokens$/i.test(axis) && /^cutokens$/i.test(k) && Array.isArray(v) && v.at(-1) === x
            ? v.slice(0, -1)
            : v,
        ];
      });
    const key = JSON.stringify(conditions);
    if (!cohorts.has(key)) cohorts.set(key, new Map());
    const group = cohorts.get(key)!;
    if (!group.has(x)) group.set(x, []);
    group.get(x)!.push(row);
  }
  for (const group of cohorts.values())
    for (const [x, current] of group) {
      const prev = group.get(x - 1)?.[0];
      if (!prev) continue;
      for (const row of current) {
        const a = metric(prev, "Grid time")!,
          b = metric(row, "Grid time")!;
        const from = " vs " + axis + "=" + (x - 1);
        if ((metric(prev, "Peak live UB")?.delta ?? 0) * (metric(row, "Peak live UB")?.delta ?? 0) < 0)
          row.flags.push("Block UB delta reversed" + from);
        if (a.after && b.after !== null && Math.abs((b.after - a.after) / a.after) >= 0.2)
          row.flags.push("After grid time changed ≥20%" + from);
        if (a.changePct !== null && b.changePct !== null && Math.abs(a.changePct - b.changePct) >= 10)
          row.flags.push("Grid delta changed ≥10 pp" + from);
      }
    }
  return axis;
}
export function summarizeBatch(batch: Batch, rates?: Rates) {
  const pair = batch.rows[batch.index];
  if (!("after" in pair)) invalid();
  const { after, before } = pair,
    chip = after.source!.chip;
  const timing = ratesFor(chip, rates);
  const rows = batch.rows.map((row): SummaryRow => {
    if ("error" in row) return row;
    const inputs = inputsOf(row, batch.columns);
    const label = batch.columns.map((k) => k + "=" + JSON.stringify(inputs[k])).join(" · ");
    const { metrics, before, after } = compareSource(analyzeTir(row.before), analyzeTir(row.after), timing);
    return {
      label,
      inputs,
      blocks: row.after.blocks,
      metrics,
      flags: [],
      groups: [before, after].map((t) => ({ slowest: t.slowest, peakBlocks: t.peakBlocks })),
    };
  });
  return {
    axis: mark(rows, batch.columns),
    columns: batch.columns,
    kernel: after.kernel,
    chip,
    block: after.block,
    before: before.sha256,
    after: after.sha256,
    timing,
    basis:
      "Source estimates. Delta = after minus before. Rate deltas are percentage points. Times are in ns. Grid max live UB is the maximum per-block peak. Block metrics use the selected block. Groups list Before then After. Active means assigned work. Launched includes idle groups with a block. Missing metrics are unavailable.",
    selected: batch.index + 1,
    rows,
  };
}

export function batchBrief(batch: Batch, rates?: Rates) {
  const summary = summarizeBatch(batch, rates);
  return {
    selected: summary.selected,
    columns: batch.columns,
    axis: summary.axis,
    block: summary.block,
    metrics: briefMetrics,
    basis:
      "Each pair is [before, after] in ns, percent, groups or bytes in metric order. Missing values are null. Details refer to the selected row.",
    rows: summary.rows.map((row, i) =>
      "error" in row
        ? { row: i + 1, ...row }
        : {
            row: i + 1,
            label: row.label,
            blocks: row.blocks,
            flags: row.flags,
            groups: row.groups,
            values: briefMetrics.map((name) => {
              const m = row.metrics.find((x) => x.name === name);
              return m ? [m.before, m.after] : null;
            }),
          },
    ),
  };
}
