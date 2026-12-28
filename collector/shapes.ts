import type { Field } from "./python.ts";
import type { Launch } from "./source.ts";
import { analyzePair, type SourceSide } from "./source-pair.ts";
import { maxShapes, profile } from "./source-settings.ts";

export type ShapeSheet = { columns: string[]; rows: string[][] };
export type Pair = Awaited<ReturnType<typeof analyzePair>>;
export type ShapeRow = Pair | { error: string; label: string };
export type Batch = { columns: string[]; rows: ShapeRow[]; index: number };
export { maxShapes };
export function read(f: Field, v: string) {
  if (!v) throw Error("Enter " + f.name + ".");
  if (f.kind === "text") return v;
  if (f.kind === "array") {
    let a;
    try {
      a = JSON.parse(v.startsWith("[") ? v : "[" + v + "]");
    } catch {}
    if (!Array.isArray(a) || !a.every(Number.isSafeInteger))
      throw Error("Use a list of integers for " + f.name + ".");
    return a as number[];
  }
  if (f.kind === "flag" && /^(true|false)$/i.test(v)) return Number(v.toLowerCase() === "true");
  if (!/^-?\d+$/.test(v) || !Number.isSafeInteger(Number(v)))
    throw Error("Use an integer for " + f.name + ".");
  return Number(v);
}

type Values = Record<string, string>;
export function suggestions(fields: Field[], values: Values, chip: Launch["chip"], mixed: boolean) {
  const result = new Map<string, string>();
  const find = (key: string) =>
    Object.hasOwn(values, key)
      ? key
      : (fields.find((f) => f.name.toLowerCase() === key.toLowerCase())?.name ?? key);
  const get = (key: string) => Number(values[find(key)]);
  const put = (key: string, x: unknown) => result.set(find(key), String(x));
  const seq = get("sequences"),
    n = get("tokens"),
    stride = get("HEADS") * get("_HEAD_DIM") ** 2;
  for (const f of fields)
    if (!f.initial && /^(?:\w+\.)?(?:NUM_)?(?:CORES|CORE_NUM|BLOCK_NUM)$/i.test(f.name))
      put(f.name, profile(chip).cores * (mixed ? 1 : 2));
  if (Number.isSafeInteger(stride) && stride > 0) put("STATE_STRIDE", stride);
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
  return result;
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
  for (const [k, v] of suggestions(fields, values, chip, mixed)) {
    if (!edited.has(k) && !Object.hasOwn(overrides, k)) values[k] = v;
  }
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
    );
  return { columns: sheet.columns, rows, index };
}
