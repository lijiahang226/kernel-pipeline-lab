import { children, items, type Node, type SourceFile } from "./python.ts";
import type { Allocation } from "../viewer/tir.ts";

export type Tensor = Allocation & { shape: number[] };
export type Value = number | string | number[] | Tensor;
export type Env = Map<string, Value>;
export type Inputs = Record<string, number | string | number[]>;
export const product = (ns: number[]) => ns.reduce((a, b) => a * b, 1);
export function argumentsOf(file: SourceFile, n: Node) {
  const pos: Node[] = [],
    kw = new Map<string, Node>();
  for (const p of items(n.getChild("ArgList")!)) {
    if (p.length === 1) pos.push(p[0]);
    else if (p.length === 3 && p[1].name === "AssignOp" && !kw.has(file.text(p[0])))
      kw.set(file.text(p[0]), p[2]);
    else file.fail(n, "Unsupported argument list.");
  }
  return { op: file.text(n.firstChild!), pos, kw };
}
export function expressions(file: SourceFile, inputs: Inputs) {
  const { text, fail } = file;
  let budget = 250000;
  function tick(n: Node) {
    if (--budget < 0) fail(n, "Expansion limit reached. Try a smaller shape.");
  }
  function integer(v: Value, n: Node): number {
    return typeof v === "number" && Number.isSafeInteger(v) ? v : fail(n, "Expected a safe integer.");
  }
  function num(n: Node, e: Env) {
    return integer(value(n, e), n);
  }
  function value(n: Node, e: Env): Value {
    tick(n);
    const s = text(n),
      c = children(n);
    switch (n.name) {
      case "VariableName":
        return e.get(s) ?? fail(n, "Unresolved symbol " + s);
      case "Number": {
        const v = Number(s.replaceAll("_", ""));
        return Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER
          ? v
          : fail(n, "Invalid numeric literal.");
      }
      case "Boolean":
        return Number(s === "True");
      case "String":
        return /^(['"])[\w. -]+\1$/.test(s) ? s.slice(1, -1) : fail(n, "Expected a plain string.");
      case "TupleExpression":
      case "ArrayExpression":
        return items(n).map((p) => num(p[0], e));
      case "ParenthesizedExpression":
        return value(c[1], e);
      case "ConditionalExpression":
        return value(num(c[2], e) ? c[0] : c[4], e);
      case "UnaryExpression": {
        const v = num(c[1], e);
        switch (text(c[0])) {
          case "-":
            return -v;
          case "+":
            return v;
          case "not":
            return Number(!v);
        }
        break;
      }
      case "BinaryExpression": {
        const op = text(c[1]),
          a = value(c[0], e);
        if (op === "and" && !a) return 0;
        if (op === "or" && a) return a;
        const b = value(c[2], e);
        if (op === "==") return Number(a === b);
        if (op === "!=") return Number(a !== b);
        const l = integer(a, n),
          r = integer(b, n);
        switch (op) {
          case "and":
          case "or":
            return r;
          case "+":
            return integer(l + r, n);
          case "-":
            return integer(l - r, n);
          case "*":
            return integer(l * r, n);
          case "//":
            return integer(Math.floor(l / r), n);
          case "%":
            return integer(l - Math.floor(l / r) * r, n);
          case "<":
            return Number(l < r);
          case "<=":
            return Number(l <= r);
          case ">":
            return Number(l > r);
          case ">=":
            return Number(l >= r);
        }
        break;
      }
      case "CallExpression": {
        const { op, pos, kw } = argumentsOf(file, n);
        if (kw.size) break;
        if (op === "T.cast" && pos.length === 2 && ["int32", "int64"].includes(String(value(pos[1], e))))
          return num(pos[0], e);
        if ((op === "log" || op === "math.log") && pos.length === 1) return Math.log(num(pos[0], e));
        if (["T.min", "min", "T.max", "max", "T.ceildiv", "T.ceil_div"].includes(op) && pos.length === 2) {
          const [a, b] = pos.map((x) => num(x, e));
          return op.endsWith("min")
            ? Math.min(a, b)
            : op.endsWith("max")
              ? Math.max(a, b)
              : integer(Math.ceil(a / b), n);
        }
        if (["int", "T.int32", "T.int64"].includes(op) && pos.length === 1) return num(pos[0], e);
        break;
      }
      case "MemberExpression": {
        if (/^T\.(?:float16|bfloat16|float32|float64|u?int(?:8|16|32|64)|bool)$/.test(s)) return s.slice(2);
        if (n.getChild("PropertyName") && Object.hasOwn(inputs, s)) return inputs[s];
        const sub = n.getChild("Subscript");
        if (!sub || items(sub).length !== 1) break;
        const a = value(c[0], e),
          idx = num(items(sub)[0][0], e);
        if (typeof a !== "object") break;
        const v = Array.isArray(a) ? a : inputs[a.name];
        if (!Array.isArray(v) || !Number.isSafeInteger(v[idx]))
          return fail(n, "Missing control value for " + s);
        return v[idx];
      }
    }
    return fail(n, "Unsupported expression " + s.slice(0, 80));
  }
  function tensor(n: Node, e: Env): Tensor {
    const v = value(n, e);
    return typeof v === "object" && !Array.isArray(v) ? v : fail(n, "Expected a tensor.");
  }
  function region(n: Node, e: Env) {
    const sub = n.getChild("Subscript");
    const t = tensor(sub ? n.firstChild! : n, e);
    const idx = sub ? items(sub).map((p) => p[0]) : [];
    if (idx.length > t.shape.length) fail(n, "Too many indices for " + t.name);
    const start: number[] = [],
      extent: number[] = [];
    for (const [i, dim] of t.shape.entries()) {
      const x = idx[i];
      let a = 0,
        b = dim;
      if (x?.name === "Slice") {
        const c = children(x),
          sep = c.findIndex((y) => y.name === ":");
        if (c.filter((y) => y.name === ":").length !== 1) fail(n, "Strided slices are unsupported.");
        if (sep > 0) a = num(c[0], e);
        if (c[sep + 1]) b = num(c[sep + 1], e);
      } else if (x) {
        a = num(x, e);
        b = a + 1;
      }
      if (a < 0 || b > dim || a >= b)
        fail(n, "Invalid slice of " + t.name + " on axis " + i + " (" + a + "…" + b + " of " + dim + ").");
      start.push(a);
      extent.push(b - a);
    }
    return { t, start, extent, bytes: product(extent) * (t.bytes / product(t.shape)) };
  }
  function loop(n: Node, e: Env) {
    const call = n.getChild("CallExpression");
    if (!call) return fail(n, "Expected range or T.Serial.");
    const { op, pos, kw } = argumentsOf(file, call);
    const pipelined = op === "T.Pipelined";
    let offset = false;
    if (pipelined && kw.has("annotations")) {
      const dict = kw.get("annotations")!;
      const entries = children(dict)
        .slice(1, -1)
        .filter((n) => n.name !== ",");
      if (
        dict.name !== "DictionaryExpression" ||
        entries.length !== 3 ||
        entries[1].name !== ":" ||
        value(entries[0], e) !== "enable_offset"
      )
        fail(dict, "Only enable_offset is supported in pipeline annotations.");
      const v = num(entries[2], e);
      if (v !== 0 && v !== 1) fail(dict, "Expected a boolean enable_offset.");
      offset = !!v;
      kw.delete("annotations");
    }
    if (
      !["T.Serial", "T.serial", "T.Unroll", "T.unroll", "range", "T.Pipelined"].includes(op) ||
      pos.length < 1 ||
      pos.length > 2 ||
      (kw.size &&
        !(pipelined && kw.size === 1 && kw.has("num_stages")) &&
        !(op.toLowerCase() === "t.unroll" && kw.size === 1 && kw.has("explicit")))
    )
      fail(n, "Unsupported loop " + op + ". Use a serial range with unit step.");
    if (kw.has("num_stages") && num(kw.get("num_stages")!, e) < 0) fail(n, "Invalid pipeline depth.");
    const start = pos.length === 2 ? num(pos[0], e) : 0,
      end = num(pos.at(-1)!, e);
    return { start, end, id: text(n.getChild("VariableName")!), pipelined, offset };
  }
  return { value, num, tensor, region, loop, tick };
}
