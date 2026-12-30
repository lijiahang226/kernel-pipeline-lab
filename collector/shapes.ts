import type { Dimension, Field } from "./python.ts";
import type { Launch } from "./source.ts";
import { analyzePair, type SourceSide } from "./source-pair.ts";
import { maxShapes, profile } from "./source-settings.ts";

export type ShapeSheet = { columns: string[]; rows: string[][] };
export type Pair = Awaited<ReturnType<typeof analyzePair>>;
export type ShapeRow = Pair | { error: string; label: string };
export type Batch = { columns: string[]; rows: ShapeRow[]; index: number };
export { maxShapes };
export class InputIssue extends Error {
  field: string;
  constructor(field: string, why: string) {
    super(why + field + ".");
    this.field = field;
  }
}
export function read(f: Field, v: string) {
  if (!v) throw new InputIssue(f.name, "Enter ");
  if (f.kind === "text") return v;
  if (f.kind === "float") {
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(v) || !Number.isFinite(Number(v)))
      throw new InputIssue(f.name, "Use a finite number for ");
    return Number(v);
  }
  if (f.kind === "array") {
    let a;
    try {
      a = JSON.parse(v.startsWith("[") ? v : "[" + v + "]");
    } catch {}
    if (!Array.isArray(a) || !a.every(Number.isSafeInteger))
      throw new InputIssue(f.name, "Use a list of integers for ");
    return a as number[];
  }
  if (f.kind === "flag" && /^(true|false)$/i.test(v)) return Number(v.toLowerCase() === "true");
  if (!/^-?\d+$/.test(v) || !Number.isSafeInteger(Number(v)))
    throw new InputIssue(f.name, "Use an integer for ");
  return Number(v);
}

type Values = Record<string, string>;
export const coreField = /^(?:\w+\.)*(?:(?:\w+_)?cores|(?:num_)?core_num|block_num|num_blocks)$/i;
export function suggestions(
  fields: Field[],
  values: Values,
  chip: Launch["chip"],
  mixed: boolean,
  fixed = new Set<string>(),
) {
  const result = new Map<string, string>();
  const find = (key: string) =>
    Object.hasOwn(values, key)
      ? key
      : (fields.find((f) => f.name.toLowerCase() === key.toLowerCase())?.name ?? key);
  const get = (key: string) => Number(values[find(key)]);
  const put = (key: string, x: unknown) => result.set(find(key), String(x));
  for (const f of fields) {
    const h = f.host;
    if (!h?.axis || !h.tiers || fixed.has(f.name)) continue;
    const n = get(h.axis);
    const tier = h.tiers.find(([end]) => n > 0 && n <= end);
    if (tier) put(f.name, tier[1]);
  }
  const seq = get("sequences"),
    n = get("tokens"),
    stride = get("HEADS") * get("_HEAD_DIM") ** 2;
  for (const f of fields)
    if (f.kind === "number" && !f.imported && !f.initial && coreField.test(f.name))
      put(f.name, profile(chip).cores * (mixed ? 1 : 2));
  if (
    Number.isSafeInteger(stride) &&
    stride > 0 &&
    !fields.some((f) => /^state_stride$/i.test(f.name) && f.stride)
  )
    put("STATE_STRIDE", stride);
  if (Number.isSafeInteger(seq) && seq > 0 && seq <= 1024) {
    const list = (count: number, fn: (i: number) => number) =>
      JSON.stringify(Array.from({ length: count }, (_, i) => fn(i)));
    if (Number.isSafeInteger(n))
      put(
        "CuTokens",
        list(seq + 1, (i) => Math.floor((i * n) / seq)),
      );
    put(
      "Slots",
      list(seq, (i) => i + (seq < get("state_pages") ? 1 : 0)),
    );
    put(
      "HasState",
      list(seq, () => 1),
    );
  }
  const byName = new Map(fields.map((f) => [f.name, f]));
  const visiting = new Set<string>(),
    unresolved = new Set<string>();
  function resolve(dim: Dimension): number {
    if (typeof dim === "number") return dim;
    if (typeof dim === "object") {
      const a = resolve(dim.left),
        b = resolve(dim.right);
      const value =
        dim.op === "+" ? a + b : dim.op === "-" ? a - b : dim.op === "*" ? a * b : Math.floor(a / b);
      return Number.isSafeInteger(value) ? value : NaN;
    }
    const key = find(dim),
      f = byName.get(key);
    if (!f || visiting.has(key) || unresolved.has(key)) return NaN;
    if (fixed.has(key) || f.imported) return Number(values[key] ?? f.imported?.value);
    if (result.has(key)) return Number(result.get(key));
    if (f.initial || f.host?.value) return Number(values[key] ?? f.initial ?? f.host?.value);
    if (f.minimum && !f.stride) {
      visiting.add(key);
      const bound = Math.max(...f.minimum.map(resolve));
      visiting.delete(key);
      const value = Math.max(bound, Number(values[key] || 0));
      if (Number.isSafeInteger(value) && value > 0) {
        put(key, value);
        return value;
      }
      unresolved.add(key);
      return NaN;
    }
    if (!f.stride) return Number(values[key]);
    visiting.add(key);
    const width = resolve(f.stride.width),
      inner = resolve(f.stride.inner);
    visiting.delete(key);
    const n = width * inner * (f.stride.factor ?? 1);
    if (width <= 0 || inner <= 0 || !Number.isSafeInteger(n)) {
      unresolved.add(key);
      return NaN;
    }
    put(key, n);
    return n;
  }
  for (const f of fields) {
    if (f.stride || f.minimum) resolve(f.name);
    if (f.kind !== "array" || f.controlShape?.length !== 1 || result.has(f.name)) continue;
    const [dim] = f.controlShape;
    const size = resolve(dim.size);
    const count = (size === 0 && dim.fallback !== undefined ? resolve(dim.fallback) : size) + dim.extra;
    if (!Number.isSafeInteger(count) || count <= 0 || count > 1024) continue;
    const key = f.name.toLowerCase().replaceAll("_", "");
    let sample: ((i: number) => number) | undefined;
    const total = n || get("num_tokens");
    if (
      /^(?:cu(?:tokens|seqlens|lengths)|offsets|starts)$/.test(key) &&
      count > 1 &&
      Number.isSafeInteger(total) &&
      total >= count - 1
    )
      sample = (i) => Math.floor((i * total) / (count - 1));
    if (/^(?:ends|lens|lengths|seqlens)$/.test(key) && Number.isSafeInteger(total) && total >= count)
      sample = (i) =>
        Math.floor(((i + 1) * total) / count) - (key === "ends" ? 0 : Math.floor((i * total) / count));
    if (/^(?:pos|positions|positionids|indices|slots?)$/.test(key)) sample = (i) => i;
    if (key === "slots" && get("pages") > count) sample = (i) => i + 1;
    if (key === "pos" && get("logical_capacity") > 0 && get("pool") > 0) {
      const start = Math.floor((get("logical_capacity") * get("pool")) / 2);
      if (Number.isSafeInteger(start + count)) sample = (i) => start + i;
    }
    if (key === "lengths" && !total) sample = () => 1;
    if (/^(indices|final)$/.test(key) && get("null_block_id") === 0)
      sample = (i) => i + (key === "final" ? 2 : 1);
    if (f.elementStride) {
      const step = f.elementStride.reduce<number>((n, s) => n * resolve(s), 1);
      if (Number.isSafeInteger(step) && step > 0) sample = () => step;
    }
    if (/^(?:mask|flags|valid|hasstate)$/.test(key)) sample = () => 1;
    if (sample) put(f.name, JSON.stringify(Array.from({ length: count }, (_, i) => sample(i))));
  }
  return result;
}

export function trialControl(f: Field, values: Values) {
  let count = 1;
  for (const { size, extra, fallback } of f.controlShape ?? []) {
    const key =
      typeof size === "number" || Object.hasOwn(values, size)
        ? size
        : (Object.keys(values).find((k) => k.toLowerCase() === size.toLowerCase()) ?? size);
    const resolved = typeof key === "number" ? key : Number(values[key]);
    const extent =
      (resolved === 0 && fallback !== undefined
        ? typeof fallback === "number"
          ? fallback
          : Number(values[fallback])
        : resolved) + extra;
    if (!Number.isSafeInteger(extent) || extent < 1 || count * extent > 4096) return "[0]";
    count *= extent;
  }
  return JSON.stringify(Array(count).fill(0));
}

export function parseSheet(text: string, fields: Field[]): ShapeSheet {
  if (text.length > 256 * 1024) throw Error("Paste up to 256 KiB of shape values.");
  const lines = text.split(/\r?\n/).filter((s) => s.trim());
  if (lines.length < 2 || lines.length > maxShapes + 1)
    throw Error("Include column names and 1–" + maxShapes + " rows.");
  const cells = (line: string) => {
    if (line.includes("\t")) return line.split("\t").map((s) => s.trim());
    const values: string[] = [];
    let brackets = 0,
      start = 0;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === "[") brackets++;
      if (line[i] === "]") brackets--;
      if (!brackets && line[i] === ",") {
        values.push(line.slice(start, i).trim());
        start = i + 1;
      }
    }
    values.push(line.slice(start).trim());
    return values;
  };
  const columns = cells(lines[0]).map((k) => {
    const exact = fields.find((f) => f.name === k);
    if (exact) return k;
    const matches = fields.filter((f) => f.name.toLowerCase() === k.toLowerCase());
    if (matches.length !== 1)
      throw Error("Unknown or ambiguous column “" + k + "”. Use a field name from this kernel.");
    return matches[0].name;
  });
  if (new Set(columns).size !== columns.length) throw Error("Use each field only once.");
  const rows = lines.slice(1).map((line, i) => {
    const row = cells(line);
    if (row.length !== columns.length)
      throw Error(
        "Row " + (i + 1) + " needs " + columns.length + " values. Keep empty cells between separators.",
      );
    return row;
  });
  return { columns, rows };
}

export function boundarySheet(
  sheet: ShapeSheet,
  axis: string,
  tile: number,
  multiples: number,
  template = 0,
  customCu?: string,
  cuName = "CuTokens",
): ShapeSheet {
  if (
    !axis ||
    !sheet.rows[template] ||
    !Number.isSafeInteger(tile) ||
    tile < 1 ||
    !Number.isSafeInteger(multiples) ||
    multiples < 1 ||
    multiples > Math.floor(maxShapes / 3) ||
    !Number.isSafeInteger(tile * multiples + 1)
  )
    throw Error("Choose a positive integer tile and 1–21 multiples.");
  const columns = [axis, ...sheet.columns.filter((k) => k !== axis)];
  const row = columns.map((k) => sheet.rows[template][sheet.columns.indexOf(k)] ?? "");
  const cu = columns.findIndex((k) => /^cutokens$/i.test(k));
  const raw = row[cu]?.trim() || customCu;
  let prefix: number[] | undefined,
    index = cu;
  if (/^tokens$/i.test(axis) && raw) {
    const v = read({ name: cuName, kind: "array" }, raw) as number[];
    if (v.length < 2 || v[0] !== 0 || v.some((n, i) => i > 0 && n <= v[i - 1]))
      throw Error("CuTokens must start at zero and increase.");
    prefix = v.slice(0, -1);
    if (index < 0) index = columns.push(cuName) - 1;
  }
  const points = new Set<number>();
  for (let i = 1; i <= multiples; i++)
    for (const d of [-1, 0, 1]) if (tile * i + d > 0) points.add(tile * i + d);
  const rows = Array.from(points, (n) => {
    const cells = [...row];
    cells[0] = String(n);
    if (prefix) {
      if (n <= prefix.at(-1)!)
        throw Error(
          "The first point must exceed the fixed CuTokens prefix. Choose another template or tile.",
        );
      cells[index] = JSON.stringify([...prefix, n]);
    }
    return cells;
  });
  return { columns, rows };
}

export function rowInputs(
  fields: Field[],
  defaults: Values,
  edited: Set<string>,
  sheet: ShapeSheet,
  index: number,
  chip: Launch["chip"],
  mixed: boolean,
) {
  const overrides = Object.fromEntries(
    sheet.columns.map((k, i) => [k, sheet.rows[index][i].trim()]).filter(([, v]) => v),
  );
  const values = { ...defaults, ...overrides };
  const fixed = new Set([...edited, ...Object.keys(overrides)]);
  const generated = suggestions(fields, values, chip, mixed, fixed);
  for (const [k, v] of generated) if (!fixed.has(k)) values[k] = v;
  for (const f of fields)
    if (
      f.kind === "array" &&
      !fixed.has(f.name) &&
      !generated.has(f.name) &&
      defaults[f.name] === trialControl(f, defaults)
    )
      values[f.name] = trialControl(f, values);
  return Object.fromEntries(fields.map((f) => [f.name, read(f, values[f.name]?.trim())]));
}

export async function analyzeBatch(
  left: SourceSide,
  right: SourceSide,
  sheet: ShapeSheet,
  launch: (i: number) => Launch,
  swap: boolean,
  alive: () => boolean,
  progress: (n: number) => void,
): Promise<Batch> {
  const rows: ShapeRow[] = [];
  let firstError: unknown;
  if (!sheet.rows.length || sheet.rows.length > maxShapes) throw Error("Use 1–" + maxShapes + " shapes.");
  let size = 0;
  for (const [i, cells] of sheet.rows.entries()) {
    progress(i + 1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!alive()) throw Error("Analysis cancelled.");
    let row: ShapeRow;
    try {
      row = await analyzePair(left, right, launch(i), swap, alive);
    } catch (e) {
      firstError ??= e;
      row = {
        error: (e as Error).message.slice(0, 512),
        label: sheet.columns
          .map((k, j) => k + "=" + (cells[j] || "default"))
          .join(" · ")
          .slice(0, 256),
      };
    }
    if (!alive()) throw Error("Analysis cancelled.");
    size += new TextEncoder().encode(JSON.stringify(row).replaceAll("<", "\\u003c")).length;
    if (size > 60 * 1024 * 1024) throw Error("Batch exceeds 60 MiB. Split it into smaller groups.");
    rows.push(row);
  }
  const index = rows.findIndex((row) => "after" in row);
  if (index < 0)
    throw Error(
      "No valid shapes. " +
        rows
          .slice(0, 3)
          .map((row, i) => "Row " + (i + 1) + " · " + ("error" in row ? row.error : ""))
          .join(" / "),
      { cause: firstError },
    );
  return { columns: sheet.columns, rows, index };
}
