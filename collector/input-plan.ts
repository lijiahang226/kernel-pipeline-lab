import { sourceHints, type Seed, type Choice } from "./input-hints.ts";
import { bindFields, type SourceSide } from "./source-pair.ts";
import type { Field } from "./python.ts";
import { coreField, suggestions, trialControl } from "./shapes.ts";
import type { Chip } from "./source-settings.ts";

const dimensions = /^(tokens|(?:q|kv|seq)_?len|seq_length|sequence_length|num_tokens|rows|rounds|[mnks])$/i;
const primary = /^(sequences|batch(_size)?|b|h|heads|num_heads|state_pages|head_dim|width|d)$/i;
const tile = /^(?:\w+_)?chunk_size$|^(?:tile|block)_?(?:size|m|tokens)$/i;

function examples(f: Field, axis: boolean): string[] {
  const key = f.name.split(".").at(-1)!.toLowerCase();
  if (f.kind === "flag") return ["False", "True"];
  if (f.kind === "float") {
    if (/(?:^|_)(?:eps|epsilon)$/.test(key)) return ["0.000001", "0.00001"];
    if (/^(?:alpha|scale|softmax_scale)$/.test(key)) return ["1", "0.5"];
    return [];
  }
  if (f.kind === "text" && /(?:^|_)(?:slots?|indices|index|offsets?)_dtype$/.test(key))
    return ["int32", "int64"];
  if (f.kind === "text")
    return /dtype/.test(key)
      ? key === "state_dtype"
        ? ["float32", "bfloat16", "float16"]
        : ["float16", "bfloat16", "float32"]
      : [];
  if (f.kind !== "number") return [];
  if (f.stride || coreField.test(f.name) || key === "state_stride") return [];
  if (key === "hidden") return ["4096", "2048", "1024"];
  if (key === "tail_width") return ["256", "128", "64"];
  if (key === "parts" || key === "partial_width" || /^short_\w+_capacity$/.test(key))
    return ["32", "16", "64"];
  if (/(?:^|_)(?:scale_group|chunk)$/.test(key)) return ["64", "128", "32"];
  if (/(?:^|_)bytes$/.test(key)) return ["256", "512", "128"];
  if (/_pool_size$/.test(key)) return ["4", "8", "16"];
  if (key === "hint_size") return ["1", "8", "16"];
  if (/^(?:b|bs|batch|batch_size|(?:num_)?(?:seqs|sequences|reqs|requests|splits|groups|layers))$/.test(key))
    return ["1", "2", "4", "8"];
  if (key === "state_pages") return ["3", "8", "16"];
  if (/^(?:h|(?:num_|n_?)?(?:q_|query_)?heads)$/.test(key)) return ["16", "8", "32", "64"];
  if (/^(?:(?:num_|n_?)?kv_heads|hkv|top_?k)$/.test(key)) return ["8", "4", "16", "32"];
  if (/^(?:use|enable|has|is|with)_\w+$/.test(key)) return ["0", "1"];
  if (/^(?:\w+_)?offset$/.test(key)) return ["0", "1"];
  if (/^(?:num_)?(?:l[01]_|epilogue_)?stages$/.test(key)) return ["2", "1", "3", "4"];
  if (key === "tokens") return ["73", "64", "65", "128"];
  if (key === "rounds") return ["4", "2", "8"];
  if (
    tile.test(key) ||
    /^(?:(?:\w+_)?(?:tile|block)(?:_?(?:[mnkdqv]|kv|rows|cols|width|height|size))?|page(?:_size)?)$/.test(key)
  )
    return ["64", "32", "128"];
  if (/^(?:num_pages|pages|buffer_rows|group_rows)$/.test(key)) return ["8", "4", "16"];
  if (/^(?:group_size|block_groups|blk_[mnk])$/.test(key)) return ["32", "64", "128"];
  if (
    axis ||
    dimensions.test(key) ||
    /^(?:(?:\w+_)?(?:dim|len|length|width|capacity)|_head_dim|seqlen|height|columns|cols|hidden_size|pitch|d)$/.test(
      key,
    )
  )
    return ["128", "64", "256", "512"];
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
    const axis = !!f.axis;
    for (const { key: side, hint } of sides) {
      const raw = f[side];
      if (!raw) continue;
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
    if (
      f.kind === "number" &&
      key.toLowerCase() === "width" &&
      fields.some((g) => g.stride?.factor && [g.stride.width, g.stride.inner].includes(key))
    )
      suggested.unshift("256");
    if (key.toLowerCase() === "topk" && fields.some((g) => g.name.toLowerCase() === "pool"))
      suggested.unshift("64");
    if (key.toLowerCase() === "splits" && fields.some((g) => /^logical_capacity$/i.test(g.name)))
      suggested.unshift("2");
    if (key.toLowerCase() === "rows" && fields.some((g) => /^parts$/i.test(g.name))) suggested.unshift("16");
    else if (
      /^(rows|tokens)$/i.test(key) &&
      fields.some((g) => /^group_rows$/i.test(g.name)) &&
      fields.some((g) => /^buffer_rows$/i.test(g.name))
    )
      suggested.unshift("256");
    else if (key.toLowerCase() === "rows" && fields.some((g) => g.name.toLowerCase() === "tokens"))
      suggested.unshift("64");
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
  return { fields, seeds, options, limits, main, differences, quick, multiple, constants: sides[0].hint.env };
}
export type InputPlan = ReturnType<typeof inputPlan>;

export function fillBlanks(plan: InputPlan, current: Record<string, string>, chip: Chip, mixed: boolean) {
  const missing = plan.fields.filter((f) => !current[f.name]?.trim());
  const fixed = new Set(plan.fields.filter((f) => current[f.name]?.trim()).map((f) => f.name));
  const values = { ...current },
    filled = new Map<string, Seed>();
  function put(key: string, value: string, origin: string) {
    values[key] = value;
    filled.set(key, { value, origin });
  }
  for (const f of missing) {
    const key = f.name,
      seed = plan.seeds.get(key);
    if (seed) {
      put(key, seed.value, seed.origin);
      if (seed.origin !== "Example") fixed.add(key);
    } else if (f.kind !== "array") {
      const hint = key.split(".").at(-1)!.toLowerCase();
      const fallback =
        f.kind === "text"
          ? /layout|format/.test(hint)
            ? "ND"
            : "default"
          : f.kind === "flag"
            ? "False"
            : /(?:^|_)(?:index|idx|id|start|offset|addr|ptr|padding|bias)$/.test(hint)
              ? "0"
              : /^(?:pool|pool_size)$/.test(hint)
                ? "4"
                : "1";
      put(key, fallback, "Trial");
    }
  }
  for (const f of missing) {
    if (f.kind !== "number") continue;
    const step = plan.multiple(f.name, values);
    if (step <= 1 || Number(values[f.name]) % step === 0) continue;
    const choices = plan.limits.get(f.name);
    const choice = choices?.find((v) => Number(v) % step === 0);
    if (choice) put(f.name, choice, "Constraint");
    else if (!choices) put(f.name, String(step), "Trial");
  }
  const generated = suggestions(plan.fields, values, chip, mixed, fixed);
  for (const { name } of missing) {
    if (!fixed.has(name) && generated.has(name))
      put(name, generated.get(name)!, coreField.test(name) ? "Chip" : "Derived");
  }
  for (const f of missing)
    if (f.kind === "array" && !filled.has(f.name)) put(f.name, trialControl(f, values), "Trial");
  return filled;
}
