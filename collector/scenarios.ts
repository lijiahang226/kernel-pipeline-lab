import { assignment, body, children, walk, type Node } from "./python.ts";
import { argumentsOf, expressions, type Env, type Inputs } from "./expressions.ts";
import { inputPlan, fillBlanks } from "./input-plan.ts";
import { read, suggestions, trialControl } from "./shapes.ts";
import { trialLaunch, type CrossInputs, type CrossBundle } from "./cross-input.ts";
import { simulateCross } from "./cross-source.ts";
import { analyzePython, IdleBlock } from "./source.ts";
import { hasEngineScopes } from "./structure.ts";
import type { Chip } from "./source-settings.ts";

type Scenario = { label: string; inputs: CrossInputs };
export type Sample = Scenario & {
  block: number;
  active: number;
  tested: number;
  loads: boolean;
  compute: boolean;
  issue?: string;
};
const cap = 1048576;
function gates({ file, k }: CrossBundle, inputs: CrossInputs) {
  const { text } = file;
  const env: Env = new Map(),
    defs = new Map<string, Node>();
  for (const [key, value] of Object.entries(inputs))
    if (typeof value === "number" || typeof value === "string") env.set(key, value);
  const expr = expressions(file, {});
  function constant(n: Node) {
    try {
      const v = expr.value(n, env);
      return typeof v === "number" && Number.isSafeInteger(v) ? v : undefined;
    } catch {
      return;
    }
  }
  for (const n of k.constants) {
    const { left, right } = assignment(n);
    if (left.length !== 1 || right.length !== 1) continue;
    const v = constant(right[0]);
    if (v !== undefined) env.set(text(left[0]), v);
  }
  const found: { min: number; patch: CrossInputs }[] = [];
  const lanes: { axis: string; divisor: string; width: number }[] = [];
  // Invert simple integer bounds to reach an alternate path. The actual interpreter verifies each proposal.
  walk(body(k.entry), (n) => {
    if (found.length >= 8) return false;
    if (n.name === "CallExpression" && /^T\.(serial|Serial)$/.test(text(n.firstChild!))) {
      const [start, end, step] = children(n.getChild("ArgList")!).filter(
        (t) => !["(", ")", ","].includes(t.name),
      );
      if (start && end?.name === "BinaryExpression" && step) {
        const [x, op, y] = children(end);
        const width = constant(step),
          factor = y && constant(y);
        if (
          y &&
          text(op) === "*" &&
          width &&
          factor &&
          factor > 1 &&
          width >= factor &&
          k.fields.some((f) => f.axis && f.name === text(x))
        )
          lanes.push({ axis: text(x), divisor: text(y), width });
      }
    }
    if (n.name === "AssignStatement") {
      const { left, right } = assignment(n);
      if (left.length === 1 && right.length === 1 && left[0].name === "VariableName")
        defs.set(text(left[0]), right[0]);
    }
    if (n.name !== "BinaryExpression") return;
    const [a, op, b] = children(n);
    if (!b || ![">", ">=", "<="].includes(text(op)) || b.name !== "VariableName") return;
    const limit = constant(b);
    if (!limit || limit < 1 || limit >= cap) return;
    const patch: CrossInputs = Object.create(null);
    let budget = 36;
    function requireAtLeast(x: Node, need: number): boolean {
      if (--budget < 0 || need <= 0 || need > cap || !Number.isSafeInteger(need)) return false;
      const key = text(x),
        def = defs.get(key);
      if (def) return requireAtLeast(def, need);
      if (x.name === "VariableName" && typeof inputs[key] === "number") {
        const field = k.fields.find((f) => f.name === key);
        if (!field || field.imported || field.initial) return false;
        patch[key] = Math.max(need, Number(inputs[key]));
        return true;
      }
      if (x.name === "MemberExpression" && x.getChild("Subscript")) {
        const id = text(x.firstChild!),
          v = inputs[id];
        if (!Array.isArray(v) || !v.length || v.length > 1024 || (v.length === 1 && need <= v[0]))
          return false;
        patch[id] = v.map((_, i) => need + i);
        return true;
      }
      if (x.name === "CallExpression") {
        const { op, pos } = argumentsOf(file, x);
        if (op === "T.min" && pos.length === 2) return pos.every((y) => requireAtLeast(y, need));
        if (op === "T.if_then_else" && pos.length === 3) return requireAtLeast(pos[1], need);
        if (op === "T.cast" && pos.length) return requireAtLeast(pos[0], need);
      }
      if (x.name === "ParenthesizedExpression") return requireAtLeast(children(x)[1], need);
      if (x.name !== "BinaryExpression") return false;
      const [left, operator, right] = children(x),
        v = constant(right);
      if (v === undefined) return false;
      switch (text(operator)) {
        case "+":
          return requireAtLeast(left, need - v);
        case "-":
          return requireAtLeast(left, need + v);
        case "//":
          return v > 0 && requireAtLeast(left, need * v);
        case "*":
          return v > 0 && requireAtLeast(left, Math.ceil(need / v));
        default:
          return false;
      }
    }
    try {
      if (requireAtLeast(a, limit + (text(op) === ">=" ? 0 : 1)) && Object.values(patch).some(Array.isArray))
        found.push({ min: limit, patch });
    } catch {
      return;
    }
  });
  for (const { patch } of found) {
    for (const { axis, divisor, width } of lanes) {
      const d = Number(inputs[divisor]);
      if (d > 0 && width >= d) patch[axis] = Math.ceil(width / d);
    }
  }
  return found.sort((a, b) => b.min - a.min);
}

function extentHints(
  { k, file }: CrossBundle,
  base: CrossInputs,
  patch: CrossInputs,
  fixed: (key: string) => boolean,
) {
  const { text } = file;
  const env: Env = new Map();
  const expr = expressions(file, {});
  for (const [key, value] of Object.entries({ ...base, ...patch }))
    if (typeof value === "number") env.set(key, value);
  for (const node of k.constants) {
    const { left, right } = assignment(node);
    if (left.length === 1 && right.length === 1)
      try {
        env.set(text(left[0]), expr.value(right[0], env));
      } catch {
        continue;
      }
  }
  let scope = k.entry;
  for (let p = k.entry.parent; p; p = p.parent)
    if (p.name === "FunctionDefinition") {
      scope = p;
      break;
    }
  walk(body(scope), (n) => {
    if (n.name !== "BinaryExpression") return;
    const [a, op, b] = children(n);
    if (!b || ![">", ">="].includes(text(op)) || a.name !== "VariableName" || b.name !== "BinaryExpression")
      return;
    const key = text(a);
    if (
      fixed(key) ||
      typeof base[key] !== "number" ||
      !children(b).some((t) => Object.hasOwn(patch, text(t)))
    )
      return;
    try {
      const target = expr.value(b, env);
      if (
        typeof target === "number" &&
        Number.isSafeInteger(target) &&
        target > Number(patch[key] ?? base[key]) &&
        target <= cap
      )
        patch[key] = target;
    } catch {
      return;
    }
  });
}

export function candidates(bundle: CrossBundle, chip: Chip) {
  const { file, k } = bundle,
    index = file.kernels.indexOf(k),
    split = hasEngineScopes(file, k);
  const plan = inputPlan({ file, index, name: "source.py" });
  const initial = Object.fromEntries(plan.fields.map((f) => [f.name, plan.seeds.get(f.name)?.value ?? ""]));
  for (const [key, seed] of fillBlanks(plan, initial, chip, k.mixed)) initial[key] = seed.value;
  const base: CrossInputs = split
    ? trialLaunch(file, k, chip)
    : Object.fromEntries(plan.fields.map((f) => [f.name, read(f, initial[f.name])]));
  const options: Scenario[] = [];
  const fixed = (key: string) => !!plan.seeds.has(key) && plan.seeds.get(key)?.origin !== "Example";
  const include = (label: string, patch: CrossInputs = {}) => {
    const inputs = { ...base, ...patch };
    const values = Object.fromEntries(
      Object.entries(inputs).map(([key, v]) => [key, Array.isArray(v) ? JSON.stringify(v) : String(v)]),
    );
    const frozen = new Set(plan.fields.filter((f) => fixed(f.name) && !f.host?.tiers).map((f) => f.name));
    for (const key of Object.keys(patch)) frozen.add(key);
    const generated = suggestions(plan.fields, values, chip, k.mixed || split, frozen);
    for (const f of plan.fields) {
      if (frozen.has(f.name)) continue;
      const v = generated.get(f.name);
      if (v !== undefined) {
        values[f.name] = v;
        inputs[f.name] = read(f, v);
      } else if (f.kind === "array" && !split && Object.keys(patch).length) {
        const old = base[f.name],
          blank = JSON.parse(trialControl(f, values));
        if (Array.isArray(old) && old.length !== blank.length && old.every((x) => x === 0))
          inputs[f.name] = blank;
      }
    }
    for (const f of plan.fields) {
      const value = inputs[f.name],
        allowed = plan.limits.get(f.name);
      if (
        f.kind === "number" &&
        (Number(value) % plan.multiple(f.name, values) !== 0 || (allowed && !allowed.includes(String(value))))
      )
        return;
      if (
        f.kind === "array" &&
        f.controlShape &&
        Array.isArray(value) &&
        value.length !== JSON.parse(trialControl(f, values)).length
      )
        return;
    }
    const key = JSON.stringify(inputs);
    if (key.length <= 16384 && !options.some((o) => JSON.stringify(o.inputs) === key))
      options.push({ label, inputs });
  };
  include("Initial");
  if (!split) {
    for (const { patch } of gates(bundle, base).slice(0, 2)) {
      if (!Object.keys(patch).every((key) => plan.fields.some((f) => f.name === key))) continue;
      const expanded = Object.values(patch).some((v) => typeof v === "number" && v > 1);
      if (Object.keys(patch).some(fixed)) continue;
      if (expanded) for (const f of k.fields) if (f.alternate && !fixed(f.name)) patch[f.name] = f.alternate;
      for (const [key, v] of Object.entries(patch)) {
        if (typeof v !== "number") continue;
        const size = /capacity$/i.test(key) ? 2 ** Math.ceil(Math.log2(v)) : v;
        patch[key] = size;
        const suffix = key.split("_").at(-1)!;
        if (suffix !== key && typeof base[suffix] === "number" && !fixed(suffix))
          patch[suffix] = Math.max(Number(base[suffix]), size);
      }
      if (expanded) extentHints(bundle, base, patch, fixed);
      include("Branch", patch);
    }
  }
  const axes = plan.fields.filter(
    (f) =>
      f.kind === "number" && f.axis && !fixed(f.name) && !f.stride && !f.host && Number(base[f.name]) > 0,
  );
  const byName = (r: RegExp) => axes.find((f) => r.test(f.name));
  const size = byName(/^(?:tokens|num_tokens|rows|layers|query|rounds|length|n|m)$/i) ?? axes[0];
  if (size) {
    const key = size.name,
      n = Number(base[key]),
      step = plan.multiple(key, initial);
    const tile = [...plan.constants].find(
      ([k, v]) => /(?:^|_)(?:token_tile|chunk_size|tile_rows)$/i.test(k) && typeof v === "number" && v > 1,
    )?.[1];
    const span = typeof tile === "number" ? tile : n;
    const longer = typeof tile === "number" ? Math.max(n * 2, tile * 3) : n * 2;
    for (const [label, target] of [
      ["Longer", longer],
      ["Boundary", span + 1],
      ["Grid", Math.max(n * 4, span * 3)],
    ] as const) {
      if (label === "Grid" && (split || !/\bT\.(?:Persistent|serial)\(/.test(file.text(k.entry)))) continue;
      const val = Math.ceil(target / step) * step;
      if (val > cap || val === n) continue;
      const patch: CrossInputs = { [key]: val };
      if (label === "Grid" && /\bT\.Persistent\(/.test(file.text(k.entry))) {
        const width =
          byName(/^(width|channels|columns|features)$/i) ?? plan.fields.find((f) => /^width$/i.test(f.name));
        const workers = plan.fields.find((f) => /cores$/i.test(f.name));
        if (workers && width && !fixed(width.name) && width.name !== key) {
          const groups = Math.ceil(val / span);
          const factor = 2 ** Math.ceil(Math.log2(Number(base[workers.name]) / groups));
          if (factor > 1 && factor <= 32) patch[width.name] = Number(base[width.name]) * factor;
        }
      }
      if (split) {
        const end = plan.fields.find((f) => /^ends$/i.test(f.name));
        const ends = end && base[end.name];
        if (end && Array.isArray(ends) && ends.at(-1) === n) {
          const len = (base[end.name] as number[]).length;
          patch[end.name] = Array.from({ length: len }, (_, i) => Math.floor(((i + 1) * val) / len));
          for (const f of plan.fields)
            if (/^(lens|lengths)$/i.test(f.name) && Array.isArray(base[f.name]))
              patch[f.name] = Array.from(
                { length: len },
                (_, i) => Math.floor(((i + 1) * val) / len) - Math.floor((i * val) / len),
              );
        }
      }
      include(label, patch);
    }
  }
  return options;
}

async function probe(
  bundle: CrossBundle,
  chip: Chip,
  choice: Scenario,
  split: boolean,
  alive: () => boolean,
) {
  const { file, k } = bundle;
  const sample: Sample = { ...choice, block: 0, active: 0, tested: 0, loads: false, compute: false };
  const queue = [0];
  let blocks = 0;
  for (const block of queue) {
    if (!alive()) break;
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!alive()) break;
    sample.tested++;
    try {
      let work = false,
        loads = false,
        compute = false;
      if (split) {
        const p = simulateCross(bundle, choice.inputs, chip, block, undefined, true);
        blocks = p.blocks;
        work = p.steps.some((s) => s.work > 0);
        loads = p.steps.some((s) => s.kind === "gm" && s.pipe === "MTE2");
        compute = p.steps.some((s) => s.kind === "vector" || s.kind === "cube");
      } else {
        const p = await analyzePython(
          file,
          k,
          "sample.py",
          { chip, inputs: choice.inputs as Inputs, block },
          false,
        );
        blocks = p.blocks;
        work = p.steps.length > 0;
        loads = p.steps.some((s) => s.kind === "copy" && s.pipe === "MTE2");
        compute = p.steps.some((s) => s.kind === "gemm" || s.kind === "simd");
      }
      if (work) {
        if (!sample.active) sample.block = block;
        sample.active++;
        sample.loads ||= loads;
        sample.compute ||= compute;
      }
    } catch (e) {
      const message = (e as Error).message;
      if (e instanceof IdleBlock) blocks = e.blocks;
      else sample.issue ??= "Block " + block + " · " + message;
      if (!block && !blocks && /Missing control value/.test(message)) queue.push(1);
      else if (!blocks && !sample.active) break;
    }
    if (blocks > 1 && queue.length < 3)
      for (const id of [Math.floor(blocks / 2), blocks - 1]) if (!queue.includes(id)) queue.push(id);
  }
  return sample;
}

export async function checkScenarios(bundle: CrossBundle, chip: Chip, alive = () => true) {
  const split = hasEngineScopes(bundle.file, bundle.k);
  const checked: Sample[] = [];
  for (const candidate of candidates(bundle, chip)) {
    if (!alive()) break;
    checked.push(await probe(bundle, chip, candidate, split, alive));
  }
  // Coverage, never modeled latency or bubble percentage, breaks ties between viable paths.
  const score = (s: Sample) =>
    s.active ? Number(!s.issue) * 8 + Number(s.compute) * 4 + Number(s.loads) * 2 + s.active / s.tested : -1;
  const viable = checked.filter((s) => s.active);
  const best = viable.reduce<Sample | undefined>((a, s) => (!a || score(s) > score(a) ? s : a), undefined);
  return { checked, best };
}
