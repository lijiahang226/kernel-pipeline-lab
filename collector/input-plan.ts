import { sourceHints, type Seed, type Choice } from "./input-hints.ts";
import { bindFields, type SourceSide } from "./source-pair.ts";
import type { Field } from "./python.ts";

const dimensions = /^(tokens|seq_?len|seq_length|sequence_length|num_tokens|rows|rounds|[mnks])$/i;
const primary = /^(sequences|batch(_size)?|b|h|heads|num_heads|state_pages|head_dim|width|d)$/i;
const tile = /^(?:\w+_)?chunk_size$|^(?:tile|block)_?(?:size|m|tokens)$/i;

function examples(f: Field, axis: boolean): string[] {
  const key = f.name.toLowerCase();
  if (f.kind === "flag") return ["False", "True"];
  if (f.kind === "text")
    return /dtype/.test(key)
      ? key === "state_dtype"
        ? ["float32", "bfloat16", "float16"]
        : ["float16", "bfloat16", "float32"]
      : [];
  if (f.kind !== "number") return [];
  if (/^(b|batch|batch_size|sequences)$/.test(key)) return ["1", "2", "4", "8"];
  if (key === "state_pages") return ["3", "8", "16"];
  if (/^(h|heads|num_heads|n_heads)$/.test(key)) return ["16", "8", "32", "64"];
  if (key === "tokens") return ["73", "64", "65", "128"];
  if (key === "rounds") return ["4", "2", "8"];
  if (tile.test(key) || /^(value_tile|tile|(?:block|tile)_?[nk])$/.test(key)) return ["64", "32", "128"];
  if (/^(?:\w+\.)?(?:num_)?(?:cores|core_num|block_num)$/.test(key) || key === "state_stride") return [];
  if (axis || dimensions.test(key) || /^(_?head_dim|width|d)$/.test(key)) return ["128", "64", "256", "512"];
  return [];
}

export function inputPlan(left: SourceSide, right?: SourceSide) {
  const fields = bindFields(
    left.file.kernels[left.index ?? 0].fields,
    right?.file.kernels[right.index ?? 0].fields ?? [],
  );
  const seeds = new Map<string, Seed>(),
    options = new Map<string, string[]>(),
    limits = new Map<string, string[]>();
  const factors = new Map<string, (string | number)[]>();
  function multiple(k: string, values: Record<string, string>) {
    const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
    let step = 1;
    for (const d of factors.get(k) ?? []) {
      const n = typeof d === "number" ? d : Number(values[d]);
      if (!Number.isSafeInteger(n) || n < 1) continue;
      const lcm = (step / gcd(step, n)) * n;
      if (Number.isSafeInteger(lcm)) step = lcm;
    }
    return step;
  }
  const main = new Set<string>(),
    calls: Choice[] = [],
    differences = new Map<string, string>();
  const sides = [
    { key: "left", hint: sourceHints(left) },
    ...(right ? [{ key: "right", hint: sourceHints(right) } as const] : []),
  ] as const;
  for (const f of fields) {
    const key = f.name;
    const found: Seed[] = [];
    let axis = false;
    for (const { key: side, hint } of sides) {
      const raw = f[side];
      if (!raw) continue;
      axis ||= hint.axes.has(raw);
      for (const m of hint.multiples.get(raw) ?? []) {
        const d = typeof m === "number" ? m : fields.find((other) => other[side] === m)?.name;
        if (d) factors.set(key, [...(factors.get(key) ?? []), d]);
      }
      const seed = hint.defaults.get(raw);
      if (seed)
        found.push({ ...seed, origin: (right ? (side === "left" ? "A · " : "B · ") : "") + seed.origin });
      const choices = hint.allowed.get(raw);
      if (choices)
        limits.set(
          key,
          choices.filter((v) => !limits.has(key) || limits.get(key)!.includes(v)),
        );
    }
    if (dimensions.test(key) || primary.test(key) || axis) main.add(key);
    const allowed = limits.get(key);
    const valid = found.filter((s) => !allowed || allowed.includes(s.value));
    const suggested = examples(f, axis);
    const values = allowed ?? [...new Set([...valid.map((s) => s.value), ...suggested])];
    options.set(key, values);
    if (found.length > 1 && found[0].value !== found[1].value)
      differences.set(key, "A = " + found[0].value + " · B = " + found[1].value);
    if (valid.length) seeds.set(key, valid[0]);
    else if (values.length) seeds.set(key, { value: values[0], origin: allowed ? "Constraint" : "Example" });
  }
  const initial = Object.fromEntries([...seeds].map(([k, s]) => [k, s.value]));
  for (const [key] of factors) {
    const step = multiple(key, initial);
    const seed = seeds.get(key);
    if (step === 1) continue;
    const values = options.get(key)!.filter((v) => Number(v) % step === 0);
    if (!limits.has(key))
      for (const v of [step, 2 * step, 4 * step])
        if (Number.isSafeInteger(v) && !values.includes(String(v))) values.push(String(v));
    options.set(key, values);
    if (!seed && values.length) seeds.set(key, { value: values[0], origin: "Example" });
    else if (seed && (seed.origin === "Example" || seed.origin === "Constraint")) {
      if (values.length) seed.value = values[0];
      else seeds.delete(key);
    }
  }
  for (const { key: side, hint } of sides) {
    for (const call of hint.calls) {
      const pairs = fields.flatMap((f) => {
        const raw = f[side];
        return raw && Object.hasOwn(call.values, raw) ? [[f.name, call.values[raw]]] : [];
      });
      if (!pairs.length || pairs.some(([k, v]) => limits.has(k) && !limits.get(k)!.includes(v))) continue;
      const values = Object.fromEntries(pairs);
      const context = { ...initial, ...values };
      if (pairs.some(([k, v]) => factors.has(k) && Number(v) % multiple(k, context) !== 0)) continue;
      if (calls.some((c) => JSON.stringify(c.values) === JSON.stringify(values))) continue;
      calls.push({ origin: (right ? (side === "left" ? "A · " : "B · ") : "") + call.origin, values });
      for (const [k, v] of pairs) if (!options.get(k)!.includes(v)) options.get(k)!.unshift(v);
    }
  }
  const first = calls[0];
  if (first && Object.keys(first.values).some((k) => !seeds.has(k) || seeds.get(k)?.origin === "Example")) {
    for (const [k, value] of Object.entries(first.values)) seeds.set(k, { value, origin: first.origin });
  }
  const chunk = fields.find((f) => tile.test(f.name) && f.kind === "number")?.name;
  const constant = [...sides[0].hint.env].find(([k, v]) => tile.test(k) && Number.isSafeInteger(v))?.[1];
  function quick(values: Record<string, string>): Choice[] {
    if (calls.length) return calls.slice(0, 4);
    const name =
      fields.find((f) => /^tokens$/i.test(f.name) && f.kind === "number")?.name ??
      fields.find((f) => dimensions.test(f.name) && f.kind === "number")?.name;
    if (!name) return [];
    const step = multiple(name, values);
    const size = step > 1 ? step : Number(chunk ? values[chunk] : constant);
    const n = Number(seeds.get(name)?.value);
    const points =
      limits.get(name) ??
      (size > 1 && Number.isSafeInteger(size * 2)
        ? (step > 1
            ? [size, size * 2, size * 4].filter(Number.isSafeInteger)
            : [size, size + 1, size * 2]
          ).map(String)
        : n > 1 && Number.isSafeInteger(n * 2)
          ? [Math.floor(n / 2), n, n * 2].map(String)
          : []);
    const sequences = fields.find((f) => /^sequences$/i.test(f.name));
    const minTokens =
      /^tokens$/i.test(name) && sequences && fields.some((f) => /^cutokens$/i.test(f.name))
        ? Number(values[sequences.name])
        : 0;
    const valid = points.filter((v) => Number(v) % step === 0 && Number(v) >= minTokens);
    if (valid.length < 2) return [];
    return valid
      .slice(0, 4)
      .map((v) => ({ origin: limits.has(name) ? "Constraint" : "Example", values: { [name]: v } }));
  }
  return { fields, seeds, options, limits, main, differences, quick, multiple };
}
export type InputPlan = ReturnType<typeof inputPlan>;
