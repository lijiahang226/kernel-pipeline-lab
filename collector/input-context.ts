import { parser } from "@lezer/python";
import { argumentsOf, expressions, type Env, type Value } from "./expressions.ts";
import {
  assignment,
  body,
  children,
  items,
  params,
  walk,
  type Kernel,
  type Field,
  type Node,
  type SourceFile,
} from "./python.ts";
import type { Companion } from "./cross-input.ts";

type Binding = { module: string; key: string; local: string; path: string };
function bindings(raw: string, tree: Node, nested = false) {
  const bindings: Binding[] = [];
  walk(tree, (n) => {
    if (!nested && n.name !== "Script" && n.name !== "ImportStatement") return false;
    if (n.name !== "ImportStatement") return;
    const from = /^from\s+([.\w]+)\s+import\b/.exec(raw.slice(n.from, n.to))?.[1];
    const stem = from?.split(".").at(-1);
    if (!from || !stem) return;
    const parts = children(n);
    for (let i = parts.findIndex((t) => t.name === "import") + 1; i < parts.length; i++) {
      if (parts[i].name !== "VariableName") continue;
      const key = raw.slice(parts[i].from, parts[i].to);
      if (parts[i + 1]?.name === "as" && parts[i + 2]?.name === "VariableName") i += 2;
      bindings.push({ module: stem + ".py", key, local: raw.slice(parts[i].from, parts[i].to), path: from });
    }
    return false;
  });
  return bindings;
}
export function inputModules(file: SourceFile) {
  return [
    ...new Set(
      bindings(file.raw, parser.parse(file.raw).topNode)
        .filter((b) => /^\.[a-zA-Z_]\w*$/.test(b.path))
        .map((b) => b.module),
    ),
  ];
}

function moduleInfo({ name, raw }: Companion) {
  const tree = parser.parse(raw).topNode;
  let valid = true;
  walk(tree, (n) => {
    if (n.type.isError) valid = false;
    return valid;
  });
  const text = (n: Node) => raw.slice(n.from, n.to);
  const syntax = {
    text,
    fail(): never {
      throw Error("Unknown static expression");
    },
  };
  const expr = expressions(syntax, {});
  const env: Env = new Map();
  const defs = new Map<string, Node>();
  function evaluate(n: Node, scope = env) {
    try {
      return expr.value(n, scope);
    } catch {
      return undefined;
    }
  }
  for (const n of tree.getChildren("AssignStatement")) {
    const { left, right } = assignment(n);
    if (left.length !== 1 || left[0].name !== "VariableName") continue;
    const key = text(left[0]);
    env.delete(key);
    defs.delete(key);
    if (right.length !== 1) continue;
    defs.set(key, right[0]);
    const value = evaluate(right[0]);
    if (value !== undefined) env.set(key, value);
  }
  return { name, raw, tree, text, env, defs, syntax, evaluate, valid };
}
type Module = ReturnType<typeof moduleInfo>;
function literal(f: Field, v: Value | undefined) {
  if (f.kind === "number" && Number.isSafeInteger(v)) return String(v);
  if (f.kind === "float" && typeof v === "number" && Number.isFinite(v)) return String(v);
  if (f.kind === "flag" && (v === 1 || v === 0)) return v ? "True" : "False";
  if (f.kind === "text" && typeof v === "string" && v.length <= 128) return v;
}
function factory(k: Kernel) {
  for (let n = k.entry.parent; n; n = n.parent) if (n.name === "FunctionDefinition") return n;
  return k.entry;
}
type Hint = NonNullable<Field["host"]>;
function callerHints(m: Module, targets: Set<string>, file: SourceFile, k: Kernel) {
  const { tree, text, syntax, defs, evaluate } = m;
  const formals = params(factory(k));
  const names = formals.map((p) => file.text(p[0]));
  const positional = names.slice(0, names.includes("*") ? names.indexOf("*") : names.length);
  const calls: Map<string, string>[] = [];
  const inputs = k.fields.filter((f) => names.includes(f.name));
  const hints = new Map<string, Hint[]>();
  const add = (key: string, h: Hint) => hints.set(key, [...(hints.get(key) ?? []), h]);
  const records = new Map<string, string[]>();
  for (const cls of tree.getChildren("ClassDefinition")) {
    if (!/\bNamedTuple\b/.test(text(cls.getChild("ArgList") ?? cls.firstChild!))) continue;
    const keys = body(cls)
      .getChildren("AssignStatement")
      .map((s) => s.getChild("VariableName"))
      .filter((n) => !!n)
      .map(text);
    records.set(text(cls.getChild("VariableName")!), keys);
  }
  walk(tree, (n) => {
    if (n.name === "CallExpression" && targets.has(text(n.firstChild!))) {
      let args;
      try {
        args = argumentsOf(syntax, n);
      } catch {
        return;
      }
      if (
        args.pos.length > positional.length ||
        [...args.kw.keys()].some(
          (key) => !names.includes(key) || positional.slice(0, args.pos.length).includes(key),
        )
      )
        return;
      const call = new Map<string, string>();
      for (const f of inputs) {
        const arg = args.kw.get(f.name) ?? args.pos[positional.indexOf(f.name)];
        const value = arg && literal(f, evaluate(arg));
        if (value !== undefined) call.set(f.name, value);
      }
      calls.push(call);
    }
    if (n.name === "IfStatement" && n.getChild("Body")?.getChild("ReturnStatement")) {
      const cond = children(n)[1];
      if (!cond) return;
      walk(cond, (c) => {
        if (c.name !== "BinaryExpression") return;
        const [a, op, b] = children(c);
        if (!b || text(op) !== "!=" || a.name !== "VariableName" || b.name !== "VariableName") return;
        const f = inputs.find((f) => f.name.toLowerCase() === text(a).toLowerCase());
        if (
          !f ||
          !text(b)
            .toLowerCase()
            .endsWith("_" + text(a).toLowerCase())
        )
          return;
        const value = literal(f, evaluate(b));
        if (value !== undefined) add(f.name, { value, origin: "Host guard · " + m.name });
      });
    }
    if (n.name !== "CallExpression" || text(n.firstChild!) !== "next") return;
    const sel = /^next\(\s*(\w+)\s+for\s+\1\s+in\s+(\w+)\s+if\s+(\w+)\s*<=\s*\1\.(\w+)\s*\)$/.exec(text(n));
    if (!sel) return;
    const table = defs.get(sel[2]),
      axis = k.fields.find((f) => f.name.toLowerCase() === sel[3].toLowerCase());
    if (!axis || !table || !["TupleExpression", "ArrayExpression"].includes(table.name)) return;
    const rows = items(table);
    if (!rows.length || rows.length > 64) return;
    const type = text(rows[0][0].firstChild ?? rows[0][0]);
    const keys = records.get(type);
    if (!keys?.includes(sel[4])) return;
    const columns = new Map<string, [number, string][]>();
    let last = 0;
    for (const [row] of rows) {
      if (row.name !== "CallExpression" || text(row.firstChild!) !== type) return;
      let args;
      try {
        args = argumentsOf(syntax, row);
      } catch {
        return;
      }
      const at = (key: string) => args.kw.get(key) ?? args.pos[keys.indexOf(key)];
      const end = at(sel[4]) && evaluate(at(sel[4]));
      if (typeof end !== "number" || !Number.isSafeInteger(end) || end <= last) return;
      last = end;
      for (const f of inputs) {
        const key = keys.find((key) => key.toLowerCase() === f.name.toLowerCase());
        if (!key || !at(key)) continue;
        const v = literal(f, evaluate(at(key)));
        if (v !== undefined) columns.set(f.name, [...(columns.get(f.name) ?? []), [end, v]]);
      }
    }
    for (const [key, tiers] of columns)
      if (tiers.length === rows.length)
        add(key, { tiers, axis: axis.name, origin: "Host table · " + m.name });
  });
  for (const [key, value] of calls[0] ?? []) {
    if (calls.every((call) => call.get(key) === value)) add(key, { value, origin: "Host call · " + m.name });
  }
  return hints;
}

export function withInputContext(file: SourceFile, name: string, helpers: Companion[]): SourceFile {
  if (!helpers.length) return file;
  if (helpers.length > 8 || helpers.reduce((s, h) => s + h.raw.length, 0) > 1048576)
    throw Error("Use up to eight helpers totalling 1 MiB.");
  if (new Set(helpers.map((h) => h.name)).size !== helpers.length)
    throw Error("Select distinct helper files.");
  const modules = new Map(
    helpers
      .map(moduleInfo)
      .filter((m) => m.valid)
      .map((m) => [m.name, m]),
  );
  const own = bindings(file.raw, parser.parse(file.raw).topNode);
  const leaf = name.split(" · ").at(-1)!.split("/").at(-1);
  const hosts = [...modules.values()]
    .map((m) => ({ m, refs: bindings(m.raw, m.tree, true).filter((r) => r.module === leaf) }))
    .filter((x) => x.refs.length);
  const kernels = file.kernels.map((k) => {
    const target = factory(k);
    const fn = file.text(target.getChild("VariableName")!);
    const parameters = new Set([target, k.entry].flatMap((def) => params(def).map((p) => file.text(p[0]))));
    const rules = hosts.flatMap(({ m, refs }) => {
      const names = new Set(refs.filter((r) => r.key === fn).map((r) => r.local));
      return names.size ? [callerHints(m, names, file, k)] : [];
    });
    const related = [...modules.values()].filter((m) => own.some((r) => r.module === m.name));
    const choices = new Map<string, Set<number>>();
    const add = (name: string, v: Value | undefined) => {
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0 || v > 1048576) return;
      if (!choices.has(name)) choices.set(name, new Set());
      choices.get(name)!.add(v);
    };
    for (const mod of related) {
      for (const fn of mod.tree.getChildren("FunctionDefinition")) {
        const args = params(fn).map((p) => mod.text(p[0]));
        if (args.filter((a) => k.fields.some((f) => f.name === a)).length < 2) continue;
        walk(body(fn), (n) => {
          if (n.name !== "BinaryExpression") return;
          const [a, op, b] = children(n);
          if (!b || mod.text(op) !== "!=" || !args.includes(mod.text(a))) return;
          if (
            mod
              .text(b)
              .toLowerCase()
              .endsWith("_" + mod.text(a).toLowerCase())
          )
            add(mod.text(a), mod.evaluate(b));
        });
      }
      for (const [key, v] of mod.env)
        if (/^_*max_/i.test(key))
          for (const name of parameters)
            if (key.toLowerCase().endsWith("_" + name.toLowerCase())) add(name, v);
    }
    const fields = k.fields.map((field) => {
      const options = choices.get(field.name);
      const f = options?.size === 1 ? { ...field, alternate: [...options][0] } : field;
      const refs = own.filter((r) => r.local === f.name);
      if (refs.length === 1 && !parameters.has(f.name)) {
        const r = refs[0],
          m = modules.get(r.module);
        const value = m && literal(f, m.env.get(r.key));
        if (value !== undefined) return { ...f, imported: { value, origin: "Import · " + r.module } };
      }
      const hints = rules.flatMap((map) => map.get(f.name) ?? []);
      if (hints.length && hints.every((h) => JSON.stringify(h) === JSON.stringify(hints[0])))
        return { ...f, host: hints[0] };
      return f;
    });
    return { ...k, fields };
  });
  return { ...file, kernels };
}
