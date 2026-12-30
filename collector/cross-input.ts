import { parser } from "@lezer/python";
import {
  inspectPython,
  children,
  assignment,
  walk,
  SourceIssue,
  type Node,
  type SourceFile,
  type Kernel,
} from "./python.ts";
import { inputPlan, fillBlanks } from "./input-plan.ts";
import { read, suggestions } from "./shapes.ts";
import { profile, type Chip } from "./source-settings.ts";

export type Companion = { name: string; raw: string };
export type Sequence = { sequence: number; patch?: Record<string, number> };
export type CrossInputs = Record<string, string | number | number[] | null | boolean | Sequence>;
function modules(file: SourceFile) {
  const imports = [];
  for (const n of parser.parse(file.raw).topNode.getChildren("ImportStatement")) {
    const match = /^from\s+([.\w]+)\s+import\b/.exec(file.text(n));
    if (!match) continue;
    const name = match[1].split(".").at(-1);
    if (!name) continue;
    const tail = children(n).filter((c) => c.from >= n.from + match[0].length);
    const symbols = tail.filter((c) => c.name === "VariableName").map(file.text);
    const simple = symbols.length > 0 && !tail.some((c) => c.name === "as" || c.name === "*");
    imports.push({ name: name + ".py", path: match[1], symbols: simple ? symbols : undefined });
  }
  return imports;
}
export function helperNames(file: SourceFile, relativeOnly = false) {
  return [
    ...new Set(
      modules(file)
        .filter((m) => !relativeOnly || m.path.startsWith("."))
        .map((m) => m.name),
    ),
  ];
}
export function siblingNames(file: SourceFile) {
  const refs = modules(file);
  const excluded = new Set(
    refs.filter((m) => !m.symbols || !/^\.[A-Za-z_]\w*$/.test(m.path)).map((m) => m.name),
  );
  return [...new Set(refs.map((m) => m.name).filter((name) => !excluded.has(name)))];
}
function selectDefinitions(raw: string, parts: Node[], symbols: string[]) {
  const definitions = new Map<string, Node>();
  for (const n of parts) {
    const fn = n.getChild("FunctionDefinition") ?? n;
    const names = n.name === "AssignStatement" ? assignment(n).left : fn.getChildren("VariableName");
    for (const id of names) definitions.set(raw.slice(id.from, id.to), n);
  }
  const needed = new Set(symbols);
  const selected = new Set<Node>();
  for (const key of needed) {
    const n = definitions.get(key);
    if (!n || selected.has(n)) continue;
    selected.add(n);
    walk(n, (c) => {
      if (c.name === "VariableName") needed.add(raw.slice(c.from, c.to));
    });
  }
  return parts.filter((n) => selected.has(n) || n.name === "ImportStatement");
}
export function crossBundle(file: SourceFile, index: number, helpers: Companion[] = []) {
  if (helpers.length > 8 || helpers.reduce((n, h) => n + h.raw.length, 0) > 1024 * 1024)
    throw Error("Use up to eight helper files totalling 1 MiB.");
  const refs = helpers.length ? modules(file) : [];
  const imports = refs.map((m) => m.name);
  let prefix = "";
  const ranges: { name: string; start: number; line: number }[] = [];
  const names = new Set<string>();
  for (const helper of [...helpers].sort((a, b) => imports.indexOf(a.name) - imports.indexOf(b.name))) {
    if (!imports.includes(helper.name) || names.has(helper.name))
      throw Error("Expected a distinct imported module, received " + helper.name);
    names.add(helper.name);
    const raw = helper.raw;
    const parts = children(parser.parse(raw).topNode).filter(
      (n) =>
        n.name === "AssignStatement" ||
        n.name === "FunctionDefinition" ||
        (n.name === "DecoratedStatement" && /^@(?:\w+\.)?macro\b/.test(raw.slice(n.from, n.to))) ||
        (n.name === "ImportStatement" && /\b(?:simd|vmi)\b/.test(raw.slice(n.from, n.to))),
    );
    let cursor = 0,
      line = 1;
    const matches = refs.filter((m) => m.name === helper.name);
    const selected = matches.every((m) => m.symbols)
      ? selectDefinitions(
          raw,
          parts,
          matches.flatMap((m) => m.symbols!),
        )
      : parts;
    for (const n of selected) {
      line += raw.slice(cursor, n.from).split("\n").length - 1;
      cursor = n.from;
      ranges.push({ name: helper.name, start: prefix.length, line });
      prefix += raw.slice(n.from, n.to) + "\n";
    }
  }
  if (!prefix)
    return {
      file,
      k: file.kernels[index],
      where: (offset: number) => ({ name: "", line: file.line({ from: offset }) }),
    };
  const combined = inspectPython(prefix + file.raw);
  ranges.push({ name: "", start: prefix.length, line: 1 });
  const numbered = ranges.map((r) => ({ ...r, first: combined.line({ from: r.start }) }));
  const where = (offset: number) => {
    const ref = numbered.findLast((r) => r.start <= offset)!;
    return { name: ref.name, line: ref.line + combined.line({ from: offset }) - ref.first };
  };
  const fail: SourceFile["fail"] = (n, ...args) => {
    try {
      return combined.fail(n, ...args);
    } catch (err) {
      if (err instanceof SourceIssue) {
        const { name, line } = where(n.from);
        err.message = err.message.replace(/^Python L\d+/, () => (name || "Python") + " L" + line);
      }
      throw err;
    }
  };
  const original = file.kernels[index];
  for (const f of combined.kernels[index].fields) {
    const source = original.fields.find((field) => field.name === f.name);
    if (source?.host) f.host = source.host;
    if (source?.imported) f.imported = source.imported;
    if (source?.alternate) f.alternate = source.alternate;
  }
  return { file: { ...combined, fail }, k: combined.kernels[index], where };
}
export type CrossBundle = ReturnType<typeof crossBundle>;

function dynamicAxes(file: SourceFile, k: Kernel) {
  const axes = new Map<string, string>();
  for (const n of k.constants) {
    const { left, right } = assignment(n);
    if (left.length !== 1 || right.length !== 1) continue;
    const label = /^T\.dynamic\(\s*["'](\w+)["']\s*\)$/.exec(file.text(right[0]));
    if (label) axes.set(file.text(left[0]), label[1].toLowerCase());
  }
  return axes;
}
function tokenFields(k: Kernel, axes: Map<string, string>) {
  const tokens = k.fields.filter(
    (f) => f.kind === "number" && /^(num_)?tokens$/i.test(axes.get(f.name) ?? f.name),
  );
  const ends = k.fields.find(
    (f) => f.kind === "array" && /^ends$/i.test(f.name) && f.controlShape?.length === 1,
  );
  if (tokens.length === 1 && ends) return { count: tokens[0].name, ends: ends.name };
}
export function paddingHint({ file, k }: CrossBundle, inputs: CrossInputs) {
  const fields = tokenFields(k, dynamicAxes(file, k));
  if (!fields) return;
  const total = inputs[fields.count];
  const ends = inputs[fields.ends];
  if (typeof total !== "number" || !Array.isArray(ends) || !ends.length) return;
  const last = ends.at(-1)!;
  if (Number.isSafeInteger(last) && last >= 0 && last < total)
    return (
      fields.ends +
      " covers " +
      last +
      " of " +
      total +
      " tokens. Check for padding in the remaining " +
      (total - last) +
      (total - last === 1 ? " row." : " rows.")
    );
}

export function trialLaunch(file: SourceFile, k: Kernel, chip: Chip) {
  const plan = inputPlan({ file, index: file.kernels.indexOf(k), name: "kernel.py" });
  const initial = Object.fromEntries(plan.fields.map((f) => [f.name, plan.seeds.get(f.name)?.value ?? ""]));
  const axes = dynamicAxes(file, k);
  for (const [key, label] of axes) {
    if (plan.seeds.get(key)?.origin !== "Example" || !plan.fields.some((f) => f.stride?.width === key))
      continue;
    const padded = k.constants.flatMap((statement) => {
      const target = assignment(statement).left[0];
      if (!target) return [];
      const name = file.text(target);
      if (!/^padded_/i.test(name) || !name.toLowerCase().endsWith("_" + label)) return [];
      const value = plan.constants.get(name);
      return typeof value === "number" && value > 0 && Number.isSafeInteger(value) ? [value] : [];
    });
    if (padded.length !== 1) continue;
    const width = String(padded[0]);
    const allowed = plan.limits.get(key);
    if ((!allowed || allowed.includes(width)) && Number(width) % plan.multiple(key, initial) === 0)
      initial[key] = width;
  }
  for (const [key, seed] of fillBlanks(plan, initial, chip, true)) initial[key] = seed.value;
  const tokens = tokenFields(k, axes);
  const context = tokens ? { ...initial, tokens: initial[tokens.count] } : initial;
  if (
    tokens &&
    Object.hasOwn(initial, "launch_blocks") &&
    !plan.seeds.has("launch_blocks") &&
    /^\d+$/.test(context.tokens) &&
    /\bT\.Kernel\(\s*launch_blocks\b/.test(file.text(k.entry))
  )
    initial.launch_blocks = String(Math.min(profile(chip).cores, Math.max(1, Number(context.tokens))));
  const protectedInputs = new Set(
    [...plan.seeds].filter(([, s]) => s.origin !== "Example").map(([key]) => key),
  );
  for (const [key, v] of suggestions(plan.fields, context, chip, true, protectedInputs))
    if (Object.hasOwn(initial, key) && !protectedInputs.has(key)) initial[key] = v;
  const result = Object.fromEntries(
    plan.fields.map((f) => [f.name, read(f, initial[f.name])]),
  ) as CrossInputs;
  if (
    typeof result.window_size === "number" &&
    typeof result.total_tokens === "number" &&
    plan.seeds.get("window_size")?.origin === "Example"
  ) {
    result.window_size = Math.min(4, result.window_size);
    result.total_tokens = result.window_size * Number(result.batch_size ?? 1);
  }
  // An early return under an optional argument check can select a different entry.
  const outer = k.entry.parent?.parent;
  for (const node of k.constants) {
    const { left, right } = assignment(node);
    if (left.length !== 1 || right.length !== 1) continue;
    if (
      /^head_dim$/i.test(file.text(left[0])) &&
      right[0].name === "Number" &&
      typeof result.num_heads === "number"
    ) {
      const pitch = Number(file.text(right[0])) * result.num_heads;
      for (const field of Object.keys(result)) {
        if (/_row_stride$/.test(field) && result[field] === 1) result[field] = pitch;
        if (/_total_rows$/.test(field) && typeof result[field] === "number")
          result[field] = Math.max(result[field], pitch * (Number(result.batch_size ?? 1) + 1));
      }
    }
    const match = /^(\w+)\s+is\s+not\s+None$/.exec(file.text(right[0]));
    if (!match || !Object.hasOwn(result, match[1])) continue;
    for (const prior of outer?.getChildren("IfStatement") ?? []) {
      if (prior.to > k.entry.from || file.text(children(prior)[1]) !== file.text(left[0])) continue;
      if (prior.getChild("Body")?.getChild("ReturnStatement")) result[match[1]] = null;
    }
  }
  const actual = Object.fromEntries(Object.entries(result).map(([k, v]) => [k, String(v)]));
  const generated = suggestions(plan.fields, actual, chip, true);
  for (const field of plan.fields)
    if (field.stride && !plan.seeds.has(field.name) && generated.has(field.name))
      result[field.name] = Number(generated.get(field.name));
  for (const [key, v] of Object.entries(result)) {
    if (!Array.isArray(v) || v.some(Boolean)) continue;
    if (/(^|_)indices(_|$)/i.test(key)) result[key] = v.map((_, i) => i + 1);
    if (/(^|_)starts?(_|$)/i.test(key)) result[key] = v.map((_, i) => i * Number(result.window_size ?? 1));
    if (/^(ends|lens|lengths)$/i.test(key)) result[key] = v.map((_, i) => i + 1);
  }
  return result;
}
