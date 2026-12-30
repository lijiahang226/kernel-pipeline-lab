import { assignment, body, children, items, params, walk, type Field, type Node } from "./python.ts";
import { argumentsOf, expressions, type Env } from "./expressions.ts";
import type { SourceSide } from "./source-pair.ts";

export type Seed = { value: string; origin: string };
export type Choice = { origin: string; values: Record<string, string> };

export function sourceHints(side: SourceSide) {
  const { file } = side,
    kernel = file.kernels[side.index ?? 0],
    { entry } = kernel;
  const { text, line } = file;
  let root = entry,
    factory: Node | undefined;
  while (root.parent) {
    root = root.parent;
    if (!factory && root.name === "FunctionDefinition") factory = root;
  }
  const target = factory ?? entry;
  const env: Env = new Map();
  const expr = expressions(file, {});
  const fields = new Map(kernel.fields.map((f) => [f.name, f]));
  const defaults = new Map<string, Seed>();
  const allowed = new Map<string, string[]>();
  const calls: Choice[] = [];
  const multiples = new Map<string, (string | number)[]>();
  function constrain(key: string, values: string[]) {
    const prev = allowed.get(key);
    allowed.set(key, prev ? prev.filter((v) => values.includes(v)) : [...new Set(values)]);
  }
  const evaluate = (n: Node) => {
    try {
      return expr.value(n, env);
    } catch {
      return undefined;
    }
  };
  function literal(n: Node, f: Field) {
    const val = evaluate(n);
    if (f.kind === "text")
      return typeof val === "string" && val.length > 0 && val.length <= 256 ? val : undefined;
    if (f.kind === "flag") return val === 1 ? "True" : val === 0 ? "False" : undefined;
    if (f.kind === "float" && typeof val === "number" && Number.isFinite(val)) return String(val);
    return f.kind === "number" && Number.isSafeInteger(val) ? String(val) : undefined;
  }
  function bind(n: Node) {
    const { left, right } = assignment(n);
    const vals = right.map(evaluate);
    for (const [i, t] of left.entries()) {
      if (t.name !== "VariableName") continue;
      const v = vals[i];
      if (left.length === right.length && v !== undefined) env.set(text(t), v);
      else env.delete(text(t));
    }
  }
  for (const f of fields.values()) {
    if (!f.imported) continue;
    const value = f.kind === "text" ? f.imported.value : Number(f.imported.value);
    env.set(f.name, value);
  }
  const globals = root.getChildren("AssignStatement");
  for (const n of globals) if (n.from < target.from) bind(n);
  const constants = new Map(env);
  function choices(key: string, group: Node) {
    const f = fields.get(key);
    if (!f) return;
    const members = items(group);
    if (!members.length || members.length > 32) return;
    const values = members.flatMap((part) => {
      const v = part.length === 1 ? literal(part[0], f) : undefined;
      return v === undefined ? [] : [v];
    });
    if (values.length === members.length) constrain(key, values);
  }
  for (const def of factory ? [factory, entry] : [entry]) {
    for (const p of params(def)) {
      const name = text(p[0]),
        f = fields.get(name),
        ann = p.find((n) => n.name === "TypeDef");
      if (!f) continue;
      const members = ann?.getChild("MemberExpression")?.getChild("Subscript");
      if (members && /\bLiteral\s*\[/.test(text(ann!))) choices(name, members);
      const eq = p.findIndex((t) => t.name === "AssignOp");
      const value = f.initial ?? (eq > 0 && p[eq + 1] ? literal(p[eq + 1], f) : undefined);
      if (value !== undefined) defaults.set(name, { value, origin: "Default L" + line(p[0]) });
    }
    for (const statement of body(def).getChildren("AssertStatement")) {
      const test = statement.getChild("BinaryExpression");
      if (!test) continue;
      const [a, op, b] = children(test);
      if (!b) continue;
      if (a.name === "BinaryExpression" && text(op) === "==" && evaluate(b) === 0) {
        const [name, mod, divisor] = children(a);
        const key = text(name);
        if (divisor && text(mod) === "%" && fields.get(key)?.kind === "number") {
          const d = fields.get(text(divisor))?.kind === "number" ? text(divisor) : evaluate(divisor);
          if (
            (typeof d === "string" && fields.has(d)) ||
            (typeof d === "number" && Number.isSafeInteger(d) && d > 0)
          )
            multiples.set(key, [...(multiples.get(key) ?? []), d]);
        }
      }
      if (a.name !== "VariableName") continue;
      if (text(op) === "in" && ["TupleExpression", "ArrayExpression"].includes(b.name)) choices(text(a), b);
      const f = fields.get(text(a));
      if (f && text(op) === "==") {
        const v = literal(b, f);
        if (v !== undefined) constrain(f.name, [v]);
      }
    }
  }
  const targetName = text(target.getChild("VariableName")!);
  for (let p = entry.parent; p && p.from > target.from; p = p.parent) {
    if (p.name !== "Body" || p.parent?.name !== "IfStatement") continue;
    const parts = children(p.parent),
      key = text(parts[1]);
    if (parts.length > 5 || fields.get(key)?.kind !== "flag") continue;
    defaults.set(key, {
      value: parts[2].from === p.from ? "True" : "False",
      origin: "Branch L" + line(parts[1]),
    });
  }
  // An earlier factory return may make the selected entry unreachable with the declared defaults.
  if (factory)
    for (const branch of body(factory).getChildren("IfStatement")) {
      if (branch.from >= entry.from || branch.getChildren("Body").length !== 1) continue;
      const arm = branch.getChild("Body")!;
      if (!arm.getChild("ReturnStatement")) continue;
      const inside = entry.from >= arm.from && entry.to <= arm.to;
      if (!inside && branch.to > entry.from) continue;
      const condition = children(branch)[1];
      const test = /^(not\s+)?(\w+)(?:\s*(==|!=)\s*(\d+))?$/.exec(text(condition));
      if (!test) continue;
      const f = fields.get(test[2]),
        origin = "Branch L" + line(condition);
      if (!f) continue;
      if (!test[3] && f.kind === "flag")
        defaults.set(f.name, { value: inside !== !!test[1] ? "True" : "False", origin });
      if (test[3] && f.kind === "number" && !test[1]) {
        if (inside === (test[3] === "==")) constrain(f.name, [test[4]]);
        else if (test[4] === "1")
          defaults.set(f.name, { value: String(f.alternate && f.alternate > 1 ? f.alternate : 2), origin });
      }
    }
  const formal = params(target);
  const keys = formal.map((p) => text(p[0]));
  const cutoff = keys.indexOf("*");
  const positional = keys.slice(0, cutoff < 0 ? undefined : cutoff).filter((k) => k !== "/");
  const unique = new Set<string>();
  // Lezer leaves the positional-only slash in the gap between parameter nodes.
  const end = target.getChild("ParamList")!.to;
  const split = formal.findIndex((p, i) =>
    /^\s*,\s*\//.test(file.raw.slice(p.at(-1)!.to, formal[i + 1]?.[0].from ?? end)),
  );
  const positionalOnly = keys.slice(0, split + 1);
  const later = globals.filter((n) => n.from >= target.to);
  let next = 0;
  const parent = target.parent?.name === "DecoratedStatement" ? target.parent.parent : target.parent;
  if (parent?.name === "Script" && formal.every((p) => p[0].name === "VariableName" || p.length === 1))
    walk(root, (n) => {
      if (
        calls.length >= 12 ||
        /^(FunctionDefinition|ClassDefinition|LambdaExpression|ForStatement|.*ComprehensionExpression)$/.test(
          n.name,
        )
      )
        return false;
      if (n.from < target.to || n.name !== "CallExpression" || text(n.firstChild!) !== targetName) return;
      while (next < later.length && later[next].to <= n.from) bind(later[next++]);
      if (env.has(targetName)) return;
      let args;
      try {
        args = argumentsOf(file, n);
      } catch {
        return;
      }
      if (
        args.pos.length > positional.length ||
        [...args.kw.keys()].some((k) => !keys.includes(k) || positionalOnly.includes(k))
      )
        return;
      const values = new Map<string, string>();
      for (const [i, p] of formal.entries()) {
        const key = keys[i],
          f = fields.get(key);
        if (!f || f.kind === "array") continue;
        const pos = positional.indexOf(key),
          arg = pos >= 0 ? args.pos[pos] : undefined;
        if (arg && args.kw.has(key)) return;
        const node = arg ?? args.kw.get(key);
        if (!node && !p.some((t) => t.name === "AssignOp")) return;
        const value = node ? literal(node, f) : defaults.get(key)?.value;
        if (value === undefined || (allowed.has(key) && !allowed.get(key)!.includes(value))) return;
        values.set(key, value);
      }
      if (!values.size) return;
      const id = JSON.stringify([...values]);
      if (unique.has(id)) return;
      unique.add(id);
      calls.push({ origin: "Call L" + line(n), values: Object.fromEntries(values) });
    });
  for (const f of fields.values()) {
    if (f.imported) defaults.set(f.name, f.imported);
    else if (f.host?.value !== undefined && !defaults.get(f.name)?.origin.startsWith("Branch"))
      defaults.set(f.name, { value: f.host.value, origin: f.host.origin });
  }
  return { defaults, allowed, calls, env: constants, multiples };
}
