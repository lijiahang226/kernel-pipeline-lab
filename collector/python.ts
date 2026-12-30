import { parser } from "@lezer/python";

export type Node = ReturnType<typeof parser.parse>["topNode"];
export class SourceIssue extends Error {
  snippet: [string, string, string];
  invalid?: string;
  references = new Set<string>();
  constructor(message: string, snippet: [string, string, string], invalid?: string) {
    super(message);
    this.snippet = snippet;
    this.invalid = invalid;
  }
}
export type Extent = string | number;
export type Dimension = Extent | { op: string; left: Dimension; right: Dimension };
export type Field = {
  name: string;
  kind: "number" | "float" | "text" | "array" | "flag";
  initial?: string;
  axis?: boolean;
  stride?: { width: Dimension; inner: Dimension; factor?: number };
  minimum?: Dimension[];
  imported?: { value: string; origin: string };
  host?: { origin: string; value?: string; axis?: string; tiers?: [number, string][] };
  alternate?: number;
  elementStride?: Extent[];
  controlShape?: { size: Extent; extra: number; fallback?: Extent }[];
};
export interface Kernel {
  name: string;
  entry: Node;
  macros: Map<string, Node>;
  constants: Node[];
  matches: Map<number, string>;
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
export function dynamicList(left: Node[], right: Node[], text: (n: Node) => string) {
  if (right.length !== 1 || right[0].name !== "ArrayComprehensionExpression") return false;
  const parts = children(right[0]);
  const [, call, loop, id, op, names] = parts;
  if (
    parts.length !== 7 ||
    call.name !== "CallExpression" ||
    text(call.firstChild!) !== "T.dynamic" ||
    loop.name !== "for" ||
    id.name !== "VariableName" ||
    op.name !== "in" ||
    !["TupleExpression", "ArrayExpression"].includes(names.name)
  )
    return false;
  const args = items(call.getChild("ArgList")!),
    keys = items(names);
  return (
    args.length === 1 &&
    args[0].length === 1 &&
    text(args[0][0]) === text(id) &&
    keys.length === left.length &&
    keys.every(
      ([key, rest], i) =>
        !rest &&
        key.name === "String" &&
        left[i].name === "VariableName" &&
        text(key).slice(1, -1) === text(left[i]),
    )
  );
}
export function params(n: Node) {
  return items(n.getChild("ParamList")!);
}
export function markerNames(header: string) {
  return header
    .match(/\bas\s*\(?\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*,?\)?\s*$/)?.[1]
    .split(/\s*,\s*/);
}

function inputLayouts(
  entry: Node,
  constants: Node[],
  fields: Map<string, Field>,
  text: (n: Node) => string,
  matched: { id: string; call: Node }[],
) {
  const aliases = new Map<string, Extent>();
  const definitions = new Map<string, Node>();
  const products = new Map<string, { size: Extent; factor: number }>();
  const alternatives = new Map<string, { size: Extent; fallback: Extent }>();
  function extent(s: string): Extent | undefined {
    if (/^\d+$/.test(s) && Number.isSafeInteger(Number(s))) return Number(s);
    return aliases.get(s) ?? (fields.get(s)?.kind === "number" ? s : undefined);
  }
  for (const n of constants) {
    const { left, right } = assignment(n);
    const values = right.map((r) => extent(text(r)));
    for (const [i, target] of left.entries()) {
      const key = text(target),
        v = values[i];
      if (left.length === right.length) definitions.set(key, right[i]);
      products.delete(key);
      alternatives.delete(key);
      if (left.length === right.length && right[i].name === "BinaryExpression") {
        const [a, op, b] = children(right[i]);
        if (b && text(op) === "or") {
          const x = extent(text(a)),
            y = extent(text(b));
          if (x !== undefined && y !== undefined) alternatives.set(key, { size: x, fallback: y });
        }
        if (b && text(op) === "*") {
          const x = extent(text(a)),
            y = extent(text(b));
          if (typeof x === "number" && x > 0 && y !== undefined) products.set(key, { size: y, factor: x });
          if (typeof y === "number" && y > 0 && x !== undefined) products.set(key, { size: x, factor: y });
        }
      }
      if (values.length === left.length && v !== undefined) aliases.set(key, v);
      else aliases.delete(key);
    }
  }
  const axes = new Set<Extent>(),
    ambiguous = new Set<string>();
  const terms = new Map<string, Node>();
  const tuple = (n?: Node) => {
    for (let pass = 0; n && pass < 12 && n.name === "VariableName"; pass++) n = definitions.get(text(n));
    if (!n || !["TupleExpression", "ArrayExpression"].includes(n.name)) return [];
    return items(n).map(([v]) => {
      if (v.name === "BinaryExpression" || v.name === "ParenthesizedExpression") terms.set(text(v), v);
      return text(v);
    });
  };
  function dimension(key: string, node?: Node): Dimension | undefined {
    let budget = 48;
    function expand(n: Node): Dimension | undefined {
      if (--budget < 0) return;
      const simple = extent(text(n));
      if (simple !== undefined) return simple;
      const ref = definitions.get(text(n));
      if (ref) return expand(ref);
      const [a, op, b] = children(n);
      if (n.name === "ParenthesizedExpression" && op) return expand(op);
      if (n.name !== "BinaryExpression" || !b || !["+", "-", "*", "//"].includes(text(op))) return;
      const left = expand(a),
        right = expand(b);
      if (left !== undefined && right !== undefined) return { op: text(op), left, right };
    }
    const def = node ?? definitions.get(key) ?? terms.get(key);
    return extent(key) ?? (def && expand(def));
  }
  for (let scope: Node | null = entry; scope; scope = scope.parent) {
    if (scope.name !== "FunctionDefinition") continue;
    for (const statement of body(scope).getChildren("AssertStatement")) {
      if (scope !== entry && statement.from > entry.from) continue;
      const test = statement.getChild("BinaryExpression");
      if (!test) continue;
      const [a, sign, b] = children(test);
      if (!b || !["<", "<=", ">", ">="].includes(text(sign))) continue;
      const [upper, lower] = text(sign).startsWith("<") ? [b, a] : [a, b];
      const field = fields.get(text(upper));
      const bound = dimension(text(lower), lower);
      if (field?.kind !== "number" || bound === undefined) continue;
      (field.minimum ??= []).push(text(sign).length === 1 ? { op: "+", left: bound, right: 1 } : bound);
    }
  }
  const layouts = params(entry).flatMap((p) => {
    const call = p.find((n) => n.name === "TypeDef")?.getChild("CallExpression");
    return call && /^T\.(?:StridedTensor|Tensor|Buffer)$/.test(text(call.firstChild!))
      ? [{ id: text(p[0]), call }]
      : [];
  });
  walk(body(entry), (n) => {
    if (n.name !== "CallExpression" || text(n.firstChild!) !== "T.make_tensor_from_addr") return;
    const a = items(n.getChild("ArgList")!);
    const shape = tuple(a[1]?.[0]).slice(1).map(extent);
    const stride = a.find((p) => p.length === 3 && text(p[0]) === "strides")?.[2];
    const axis = stride?.name === "TupleExpression" ? items(stride)[0]?.[0] : undefined;
    if (!axis?.getChild("Subscript") || !shape.length || shape.some((d) => d === undefined)) return;
    const f = fields.get(text(axis.firstChild!));
    if (f?.kind === "array") f.elementStride = shape as Extent[];
  });
  for (const { id, call } of [...layouts, ...matched]) {
    const match = text(call.firstChild!) === "T.match_buffer";
    const args = items(call.getChild("ArgList")!);
    const arg = (name: string, i: number) =>
      args.find((a) => a.length === 3 && text(a[0]) === name)?.[2] ??
      (args[i]?.length === 1 ? args[i][0] : undefined);
    const shape = tuple(arg("shape", match ? 1 : 0));
    for (const dim of shape) {
      const axis = extent(dim);
      if (axis !== undefined) axes.add(axis);
    }
    const control = fields.get(id);
    if (control?.kind === "array" && shape.length && shape.length <= 16) {
      const dims = shape.flatMap((dim) => {
        const choice = alternatives.get(dim);
        if (choice) return [{ ...choice, extra: 0 }];
        const m = dim.match(/^([\w.]+)\s*\+\s*(\d+)$/);
        const size = extent(m?.[1] ?? dim);
        return size === undefined ? [] : [{ size, extra: Number(m?.[2] ?? 0) }];
      });
      if (dims.length === shape.length) control.controlShape = dims;
    }
    if (!match && text(call.firstChild!) !== "T.StridedTensor") continue;
    const strides = tuple(arg("strides", match ? -1 : 1));
    if (shape.length !== strides.length || shape.length > 16) continue;
    for (const [i, symbol] of strides.entries()) {
      const f = fields.get(symbol);
      if (!f || f.kind !== "number") continue;
      const last = i === strides.length - 1;
      const outer = products.get(shape[i + 1]),
        nested = products.get(strides[i + 1]);
      const width = last ? 1 : (outer?.size ?? dimension(shape[i + 1])),
        inner = last ? 1 : (nested?.size ?? dimension(strides[i + 1]));
      const factor = (outer?.factor ?? 1) * (nested?.factor ?? 1);
      if (
        width === undefined ||
        inner === undefined ||
        (f.stride &&
          JSON.stringify([width, inner, factor]) !==
            JSON.stringify([f.stride.width, f.stride.inner, f.stride.factor ?? 1]))
      )
        ambiguous.add(symbol);
      else f.stride = { width, inner, ...(factor !== 1 ? { factor } : {}) };
    }
  }
  for (const field of fields.values()) {
    if (axes.has(field.name)) field.axis = true;
    if (field.axis || ambiguous.has(field.name)) delete field.stride;
  }
}

export function inspectPython(raw: string) {
  if (raw.length > 1024 * 1024 || raw.includes("\0")) throw Error("Use a UTF-8 Python file up to 1 MiB.");
  const starts = [0];
  for (const m of raw.matchAll(/\n/g)) starts.push(m.index! + 1);
  function line(n: Pick<Node, "from">) {
    let low = 0,
      hi = starts.length;
    while (low + 1 < hi) {
      const mid = (low + hi) >> 1;
      if (starts[mid] <= n.from) low = mid;
      else hi = mid;
    }
    return low + 1;
  }
  const simdImports = new Map<string, string>();
  const text = (n: Node) => {
    const literal = raw.slice(n.from, n.to);
    if (n.name === "MemberExpression" && simdImports.size) {
      const dot = literal.indexOf(".");
      const prefix = dot > 0 && simdImports.get(literal.slice(0, dot));
      if (prefix) return prefix + literal.slice(dot);
    }
    return literal;
  };
  function fail(n: Node, why: string, invalid?: string, definitions?: Map<string, Node>): never {
    const number = line(n);
    const start = starts[number - 1],
      end = (starts[number] ?? raw.length + 1) - 1;
    const left = Math.max(start, n.from - 96),
      right = Math.min(end, n.from + 180);
    const unsupportedCall = n.name === "CallExpression" && why.startsWith("Unsupported");
    const stop = Math.min(unsupportedCall ? n.firstChild!.to : n.to, right);
    const issue = new SourceIssue(
      "Python L" + number + " · " + why,
      [
        (left > start ? "…" : "") + raw.slice(left, n.from).trimStart(),
        raw.slice(n.from, stop),
        raw.slice(stop, right).trimEnd() + (right < end ? "…" : ""),
      ],
      invalid,
    );
    const context = n.parent?.name === "ArgList" ? n.parent : n;
    const collect = (c: Node) => {
      if (c.name === "VariableName" && c.nextSibling?.name !== "AssignOp") issue.references.add(text(c));
      if (c.name === "MemberExpression" && c.getChild("PropertyName")) issue.references.add(text(c));
    };
    walk(context, collect);
    if (definitions)
      for (const key of issue.references) {
        const rhs = definitions.get(key);
        if (rhs) walk(rhs, collect);
      }
    throw issue;
  }
  // Lezer accepts a simple with-target. Keep offsets stable and read tuple bindings from the original header.
  const normalized = raw.replace(/\bas\s+\(\s*([A-Za-z_]\w*)\s*(?:,\s*[A-Za-z_]\w*\s*)+,?\)(?=\s*:)/g, (s) =>
    s.replace("(", " ").slice(0, s.indexOf(",")).padEnd(s.length),
  );
  const tree = parser.parse(normalized).topNode;
  for (const statement of tree.getChildren("ImportStatement")) {
    const match = text(statement).match(
      /^from\s+tilelang(?:\.ascend)?\.language\s+import\s+(simd|vmi)(?:\s+as\s+(\w+))?\s*$/,
    );
    if (match) simdImports.set(match[2] ?? match[1], "T." + match[1]);
  }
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
        ...simdImports.keys(),
        "T",
        "torch",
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
    if (
      tree
        .getChildren("ImportStatement")
        .some((n) => /^from\s+contextlib\s+import\s+nullcontext\s*$/.test(text(n)))
    )
      defined.add("nullcontext");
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
      const floating =
        /\b(?:b?float(?:16|32|64)?)\b/.test(ty) ||
        (!ann && /^[-+]?(?:\d+\.\d*|\d*\.\d+|\d+e[+-]?\d+)$/i.test(initial ?? ""));
      if (initial && !/^(?:\d+|True|False|'[\w]+'|"[\w]+")$/.test(initial)) initial = undefined;
      defined.add(name);
      if (/^:\s*T\.handle\b/.test(ty)) return;
      if (/\b(?:StridedTensor|Tensor|Buffer)\s*\(/.test(ty)) tensors.add(name);
      else
        field(
          name,
          /str|\bLiteral\s*\[\s*['"]/.test(ty) || /dtype/i.test(name) || /^['"]/.test(initial ?? "")
            ? "text"
            : /bool|\bLiteral\s*\[\s*(?:True|False)\b/.test(ty) || /^(True|False)$/.test(initial ?? "")
              ? "flag"
              : floating
                ? "float"
                : "number",
          initial?.replace(/['"]/g, ""),
        );
    }
    if (factory) params(factory).forEach(formal);
    params(entry).forEach(formal);
    const handles = new Set(
      params(entry).flatMap((p) => {
        const ann = p.find((a) => a.name === "TypeDef");
        return !ann || /^:\s*T\.handle\b/.test(text(ann)) ? [text(p[0])] : [];
      }),
    );
    const matches = new Map<number, string>(),
      matched: { id: string; call: Node }[] = [];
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
          if (n.parent?.name === "MemberExpression" && text(n.parent) === "tilelang.next_power_of_2") return;
          used.add(text(n));
        }
        if (n.name === "AssignStatement") {
          const { left, right } = assignment(n);
          for (const a of left) if (a.name === "VariableName") defined.add(text(a));
          const call = right[0];
          if (
            left.length === 1 &&
            right.length === 1 &&
            call.name === "CallExpression" &&
            text(call.firstChild!) === "T.match_buffer" &&
            root.from === body(entry).from
          ) {
            const args = items(call.getChild("ArgList")!);
            const src = args.find((a) => a.length === 3 && text(a[0]) === "param")?.[2] ?? args[0]?.[0];
            if (src?.name === "VariableName" && handles.has(text(src))) {
              const id = text(left[0]);
              fields.delete(text(src));
              tensors.add(id);
              matches.set(call.from, text(src));
              matched.push({ id, call });
            }
          }
          if (dynamicList(left, right, text)) {
            for (const a of left) field(text(a));
            return false;
          }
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
        if (
          n.name === "MemberExpression" &&
          n.getChild("PropertyName") &&
          text(n.getChild("PropertyName")!) !== "itemsize" &&
          fields.has(text(n.firstChild!)) &&
          !(n.parent?.name === "CallExpression" && n.parent.firstChild?.from === n.from)
        )
          field(text(n));
        if (n.name === "MemberExpression" && n.getChild("Subscript") && tensors.has(text(n.firstChild!))) {
          const parent = n.parent;
          if (n.nextSibling?.name === "AssignOp") return;
          for (let scope = parent; scope && scope.from >= root.from; scope = scope.parent)
            if (
              scope.name === "WithStatement" &&
              scope.getChildren("CallExpression").some((c) => text(c.firstChild!) === "T.SimtVF")
            )
              return;
          if (
            parent?.name !== "ArgList" ||
            !/^T\.(?:dual_copy|copy|gemm|view|make_tensor_from_addr|simd\.|vmi\.)/.test(
              text(parent.parent!.firstChild!),
            )
          )
            controls.add(text(n.firstChild!));
        }
      });
    }
    function macroImport(c: Node) {
      const { left, right } = assignment(c);
      if (
        right.length !== 1 ||
        right[0].name !== "CallExpression" ||
        items(right[0].getChild("ArgList")!).length
      )
        return false;
      const helpers = tree
        .getChildren("FunctionDefinition")
        .concat(tree.getChildren("DecoratedStatement").map((d) => d.getChild("FunctionDefinition")!));
      const helper = helpers.find((fn) => nameOf(fn) === text(right[0].firstChild!));
      if (!helper || params(helper).length) return false;
      const result = body(helper).getChildren("ReturnStatement");
      if (result.length !== 1) return false;
      const exported = children(result[0]).filter((node) => !["return", ","].includes(node.name));
      if (exported.length !== left.length || exported.some((n) => n.name !== "VariableName")) return false;
      const defs = body(helper)
        .getChildren("DecoratedStatement")
        .filter((n) => decoratedBy(n, "macro"))
        .map((n) => n.getChild("FunctionDefinition")!);
      const refs = exported.map((id) => defs.find((fn) => nameOf(fn) === text(id)));
      if (refs.some((r) => !r)) return false;
      left.forEach((id, i) => {
        if (text(id) !== "_") macros.set(text(id), refs[i]!);
      });
      return true;
    }
    const setup = factory
      ? body(factory)
          .getChildren("AssignStatement")
          .filter((c) => c.from < entry.from && !macroImport(c))
      : [];
    scan(entry.getChild("ParamList")!);
    scan(body(entry));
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
    const bindings = [...new Set(constants)].sort((a, b) => a.from - b.from).concat(setup);
    inputLayouts(entry, bindings, fields, text, matched);
    kernels.push({
      name: nameOf(entry),
      entry,
      macros,
      constants: bindings,
      matches,
      fields: [...fields.values()],
      mixed,
    });
  }
  if (!kernels.length) throw Error("No @T.prim_func found. Open the file that defines the kernel.");
  return { kernels, text, fail, line, raw };
}
export type SourceFile = ReturnType<typeof inspectPython>;
