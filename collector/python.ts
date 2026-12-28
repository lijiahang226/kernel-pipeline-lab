import { parser } from "@lezer/python";

export type Node = ReturnType<typeof parser.parse>["topNode"];
export type Field = { name: string; kind: "number" | "text" | "array" | "flag"; initial?: string };
export interface Kernel {
  name: string;
  entry: Node;
  macros: Map<string, Node>;
  constants: Node[];
  fields: Field[];
  mixed: boolean;
}
export function children(n: Node) {
  const list: Node[] = [];
  for (let c = n.firstChild; c; c = c.nextSibling) if (c.name !== "Comment") list.push(c);
  return list;
}
export function items(n: Node) {
  const parts: Node[][] = [];
  let part: Node[] = [];
  for (const c of children(n)) {
    if (c.name === ",") {
      if (part.length) parts.push(part);
      part = [];
    } else if (!["(", ")", "[", "]"].includes(c.name)) part.push(c);
  }
  if (part.length) parts.push(part);
  return parts;
}
export function walk(n: Node, fn: (n: Node) => boolean | void) {
  if (fn(n) === false) return;
  for (let c = n.firstChild; c; c = c.nextSibling) walk(c, fn);
}
export function assignment(n: Node) {
  const a = children(n),
    eq = a.findIndex((c) => c.name === "AssignOp");
  return {
    left: a.slice(0, eq).filter((c) => c.name !== "," && c.name !== "TypeDef"),
    right: a.slice(eq + 1).filter((c) => c.name !== ","),
  };
}
export function body(n: Node) {
  return n.getChild("Body")!;
}
export function params(n: Node) {
  return items(n.getChild("ParamList")!);
}
export function markerNames(header: string) {
  return header
    .match(/\bas\s*\(?\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*,?\)?\s*$/)?.[1]
    .split(/\s*,\s*/);
}

export function inspectPython(raw: string) {
  if (raw.length > 1024 * 1024 || raw.includes("\0")) throw Error("Use a UTF-8 Python file up to 1 MiB.");
  const starts = [0];
  for (const m of raw.matchAll(/\n/g)) starts.push(m.index! + 1);
  function line(n: Node) {
    let low = 0,
      hi = starts.length;
    while (low + 1 < hi) {
      const mid = (low + hi) >> 1;
      if (starts[mid] <= n.from) low = mid;
      else hi = mid;
    }
    return low + 1;
  }
  const text = (n: Node) => raw.slice(n.from, n.to);
  function fail(n: Node, why: string): never {
    throw Error("Python L" + line(n) + " · " + why);
  }
  // Lezer accepts a simple with-target. Keep offsets stable and read tuple bindings from the original header.
  const normalized = raw.replace(/\bas\s+\(\s*([A-Za-z_]\w*)\s*(?:,\s*[A-Za-z_]\w*\s*)+,?\)(?=\s*:)/g, (s) =>
    s.replace("(", " ").slice(0, s.indexOf(",")).padEnd(s.length),
  );
  const tree = parser.parse(normalized).topNode;
  const decorated: Node[] = [];
  walk(tree, (n) => {
    if (n.type.isError) fail(n, "Cannot parse this Python syntax.");
    if (n.name === "DecoratedStatement") decorated.push(n);
  });
  const decoratedBy = (n: Node, name: string) =>
    n.getChildren("Decorator").some((d) => new RegExp("^@(?:\\w+\\.)?" + name + "\\b").test(text(d)));
  const nameOf = (n: Node) => text(n.getChild("VariableName")!);
  function outer(n: Node) {
    for (let p = n.parent; p; p = p.parent) if (p.name === "FunctionDefinition") return p;
  }
  const kernels: Kernel[] = [];
  for (const d of decorated.filter((n) => decoratedBy(n, "prim_func"))) {
    if (kernels.length >= 32) fail(d, "Limit the file to 32 kernels.");
    const entry = d.getChild("FunctionDefinition")!,
      factory = outer(d);
    const macros = new Map<string, Node>();
    for (const m of decorated.filter((n) => decoratedBy(n, "macro"))) {
      const owner = outer(m);
      if (owner && owner.from !== factory?.from) continue;
      const def = m.getChild("FunctionDefinition")!;
      macros.set(nameOf(def), def);
    }
    const constants: Node[] = [],
      fields = new Map<string, Field>(),
      defined = new Set<string>([
        "T",
        "int",
        "str",
        "bool",
        "float",
        "range",
        "log",
        "min",
        "max",
        "abs",
        "math",
        "True",
        "False",
      ]);
    const used = new Set<string>(),
      controls = new Set<string>(),
      tensors = new Set<string>();
    function field(name: string, kind: Field["kind"] = "number", initial?: string) {
      if (!fields.has(name)) fields.set(name, { name, kind, initial });
    }
    function formal(p: Node[]) {
      if (p[0].name !== "VariableName") return;
      const name = text(p[0]),
        ann = p.find((a) => a.name === "TypeDef"),
        ty = ann ? text(ann) : "";
      const eq = p.findIndex((c) => c.name === "AssignOp");
      let initial = eq > 0 ? text(p[eq + 1]) : undefined;
      if (initial && !/^(?:\d+|True|False|'[\w]+'|"[\w]+")$/.test(initial)) initial = undefined;
      defined.add(name);
      if (/\b(?:StridedTensor|Tensor)\s*\(/.test(ty)) tensors.add(name);
      else
        field(
          name,
          /str|\bLiteral\s*\[\s*['"]/.test(ty) || /dtype/i.test(name) || /^['"]/.test(initial ?? "")
            ? "text"
            : /bool|\bLiteral\s*\[\s*(?:True|False)\b/.test(ty) || /^(True|False)$/.test(initial ?? "")
              ? "flag"
              : "number",
          initial?.replace(/['"]/g, ""),
        );
    }
    if (factory) params(factory).forEach(formal);
    params(entry).forEach(formal);
    const globals = new Map<string, Node>();
    for (const c of tree.getChildren("AssignStatement"))
      for (const t of assignment(c).left) if (t.name === "VariableName") globals.set(text(t), c);
    let mixed = false;
    const visited = new Set<number>();
    function scan(root: Node) {
      if (visited.has(root.from)) return;
      visited.add(root.from);
      walk(root, (n) => {
        if (n.name === "TypeDef" && /\bLiteral\s*\[/.test(text(n))) return false;
        if (n.name === "VariableName") {
          if (n.nextSibling?.name === "AssignOp" && n.parent?.name === "ArgList") return;
          if (n.parent?.name === "CallExpression" && n.parent.firstChild?.from === n.from) return;
          used.add(text(n));
        }
        if (n.name === "AssignStatement") {
          const { left, right } = assignment(n);
          for (const a of left) if (a.name === "VariableName") defined.add(text(a));
          if (right.length === 1 && /^T\.dynamic\s*\(/.test(text(right[0]))) field(text(left[0]));
        }
        if (n.name === "ForStatement")
          for (const a of n.getChildren("VariableName"))
            if (a.from < n.getChild("in")!.from) defined.add(text(a));
        if (n.name === "WithStatement")
          for (const id of markerNames(raw.slice(n.from, body(n).from)) ?? []) defined.add(id);
        if (n.name === "CallExpression") {
          const op = text(n.firstChild!);
          if (op === "T.MixedKernel") mixed = true;
          const macro = macros.get(op);
          if (macro) {
            defined.add(op);
            for (const p of params(macro)) defined.add(text(p[0]));
            scan(body(macro));
          }
        }
        if (n.name === "MemberExpression" && n.getChild("PropertyName") && fields.has(text(n.firstChild!)))
          field(text(n));
        if (n.name === "MemberExpression" && n.getChild("Subscript") && tensors.has(text(n.firstChild!))) {
          const parent = n.parent;
          if (
            parent?.name !== "ArgList" ||
            !/^T\.(?:dual_copy|copy|gemm|view|make_tensor_from_addr|simd\.)/.test(
              text(parent.parent!.firstChild!),
            )
          )
            controls.add(text(n.firstChild!));
        }
      });
    }
    scan(entry.getChild("ParamList")!);
    scan(body(entry));
    const setup = factory
      ? body(factory)
          .getChildren("AssignStatement")
          .filter((c) => c.from < entry.from)
      : [];
    for (const c of setup) scan(c);
    for (const name of used) {
      if (defined.has(name)) continue;
      const statement = globals.get(name);
      if (statement) {
        constants.push(statement);
        scan(statement);
      } else field(name, /dtype/i.test(name) ? "text" : "number");
    }
    for (const a of controls) field(a, "array");
    for (const key of fields.keys()) if (key.includes(".")) fields.delete(key.split(".")[0]);
    if (fields.size > 128) fail(entry, "Limit the selected entry to 128 inputs.");
    kernels.push({
      name: nameOf(entry),
      entry,
      macros,
      constants: [...new Set(constants)].sort((a, b) => a.from - b.from).concat(setup),
      fields: [...fields.values()],
      mixed,
    });
  }
  if (!kernels.length) throw Error("No @T.prim_func found. Open the file that defines the kernel.");
  return { kernels, text, fail, line, raw };
}
export type SourceFile = ReturnType<typeof inspectPython>;
