import { children, items, type Node, type SourceFile } from "./python.ts";
import type { Allocation } from "../viewer/tir.ts";

export type Tensor = Allocation & { shape: number[] };
export const stageScope = Symbol("T.Stage"),
  emptyScope = Symbol("nullcontext");
export type Value = number | string | number[] | Tensor | null | symbol;
export type Env = Map<string, Value>;
export type Inputs = Record<string, number | string | number[]>;
export const widths = new Map(
  Object.entries({
    float16: 2,
    float8_e4m3fn: 1,
    float8_e5m2: 1,
    bfloat16: 2,
    float32: 4,
    float64: 8,
    int8: 1,
    uint8: 1,
    bool: 1,
    int16: 2,
    uint16: 2,
    int32: 4,
    uint32: 4,
    int64: 8,
    uint64: 8,
  }),
);
const torchAliases = new Map(
  Object.entries({
    half: "float16",
    float: "float32",
    double: "float64",
    short: "int16",
    int: "int32",
    long: "int64",
  }),
);
export const product = (ns: number[]) => ns.reduce((a, b) => a * b, 1);
type Syntax = Pick<SourceFile, "text" | "fail">;
export function argumentsOf(file: Syntax, n: Node) {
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
export function expressions(file: Syntax, inputs: Inputs) {
  const { text, fail } = file;
  const hooks: {
    macro?: (n: Node, e: Env, op: string) => Value | undefined;
    read?: (n: Node, t: Tensor, i: number) => number | undefined;
  } = {};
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
  // Lezer can attach a following boolean chain to the operand of an unparenthesized "not".
  function negate(n: Node, e: Env): Value {
    if (n.name === "BinaryExpression") {
      const [lhs, op, rhs] = children(n);
      if (op.name === "or" || op.name === "and") {
        const first = negate(lhs, e);
        return (op.name === "and") === !!first ? value(rhs, e) : first;
      }
    }
    return Number(!value(n, e));
  }
  function value(n: Node, e: Env): Value {
    tick(n);
    const s = text(n),
      c = children(n);
    switch (n.name) {
      case "None":
        return null;
      case "VariableName":
        if (e.has(s)) return e.get(s)!;
        if (s === "nullcontext") return emptyScope;
        return fail(n, "Unresolved symbol " + s);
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
        if (c[0].name === "not") return negate(c[1], e);
        const v = value(c[1], e);
        if (typeof v !== "number") break;
        switch (text(c[0])) {
          case "-":
            return -v;
          case "+":
            return v;
        }
        break;
      }
      case "BinaryExpression": {
        const op = text(c[1]);
        if (
          (op === "<" || op === ">") &&
          c[0].getChild("Subscript") &&
          c[2]?.name === "VariableName" &&
          e.get(text(c[2])) === (op === "<" ? -Infinity : Infinity)
        ) {
          const { t, extent } = region(c[0], e);
          if (product(extent) === 1 && widths.has(t.dtype)) return 0;
        }
        const a = value(c[0], e);
        if (op === "is" && c.at(-1)?.name === "None") return Number((a !== null) === (c[2].name === "not"));
        if (op === "in" || (op === "not" && c[2].name === "in")) {
          const list = value(c.at(-1)!, e);
          if (typeof a !== "number" || !Array.isArray(list)) break;
          return Number(op === "in" ? list.includes(a) : !list.includes(a));
        }
        if (op === "and" || op === "or") return (op === "and") === !!a ? value(c[2], e) : a;
        const b = value(c[2], e);
        if (op === "**" && typeof a === "number" && typeof b === "number" && Math.abs(b) <= 64) {
          const result = a ** b;
          if (Number.isFinite(result) && Math.abs(result) <= Number.MAX_SAFE_INTEGER) return result;
          return fail(n, "Power exceeds the supported numeric range.");
        }
        if (op === "==") return Number(a === b);
        if (op === "!=") return Number(a !== b);
        const l = integer(a, n),
          r = integer(b, n);
        switch (op) {
          case "&":
          case "|":
          case "^": {
            const x = BigInt(l),
              y = BigInt(r);
            return integer(Number(op === "&" ? x & y : op === "|" ? x | y : x ^ y), n);
          }
          case "+":
            return integer(l + r, n);
          case "-":
            return integer(l - r, n);
          case "*":
            return integer(l * r, n);
          case "<<":
          case ">>":
            if (r < 0 || r > 52) return fail(n, "Shift count must be between 0 and 52.");
            return integer(op === "<<" ? l * 2 ** r : Math.floor(l / 2 ** r), n);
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
        if (hooks.macro && !op.startsWith("T.")) {
          const result = hooks.macro(n, e, op);
          if (result !== undefined) return result;
        }
        if (op === "T.alloc_var" && pos.length === 1 && kw.size === 1 && kw.has("init")) {
          const type = value(pos[0], e);
          if (type === "float32") {
            const v = value(kw.get("init")!, e);
            if (typeof v === "number") return v;
          }
          if (type === "int32" || type === "int64" || type === "bool") return num(kw.get("init")!, e);
        }
        if (kw.size) break;
        if (op === "T.infinity" && pos.length === 1 && value(pos[0], e) === "float32") return Infinity;
        if (op === "T.if_then_else" && pos.length === 3) return value(num(pos[0], e) ? pos[1] : pos[2], e);
        if (
          op === "hasattr" &&
          pos.length === 2 &&
          text(pos[0]) === "T" &&
          ["Stage", "annotate_manual_multi_buffer", "annotate_buffer_versions"].includes(
            String(value(pos[1], e)),
          )
        )
          return 1;
        if (op === "T.dynamic" && pos.length === 1) {
          const key = value(pos[0], e);
          if (typeof key === "string" && Object.hasOwn(inputs, key)) return inputs[key];
        }
        if (op === "tilelang.next_power_of_2" && pos.length === 1) {
          const x = num(pos[0], e);
          if (x < 1) return fail(n, "Expected a positive size.");
          return integer(x === 1 ? 1 : 2 ** (x - 1).toString(2).length, n);
        }
        if (op.endsWith(".bit_length") && !pos.length && c[0].name === "MemberExpression") {
          const x = num(c[0].firstChild!, e);
          return x === 0 ? 0 : Math.abs(x).toString(2).length;
        }
        if (op === "T.float32" && pos.length === 1 && hooks.read) {
          const v = value(pos[0], e);
          if (typeof v === "number") return v;
        }
        if (
          (op === "T.cast" || op === "T.Cast") &&
          pos.length === 2 &&
          ["int32", "int64"].includes(String(value(pos[1], e)))
        )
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
        if (s === "T.Stage") return stageScope;
        if (n.getChild("PropertyName") && text(c.at(-1)!) === "dtype") {
          const t = e.get(text(c[0]));
          if (t && typeof t === "object" && !Array.isArray(t)) return t.dtype;
        }
        if (n.getChild("PropertyName") && text(c.at(-1)!) === "shape") {
          const t = e.get(text(c[0]));
          if (t && typeof t === "object" && !Array.isArray(t)) return t.shape;
        }
        const dtype = /^(T|torch)\.(\w+)$/.exec(s);
        if (dtype) {
          const key = dtype[1] === "torch" ? (torchAliases.get(dtype[2]) ?? dtype[2]) : dtype[2];
          if (widths.has(key)) return key;
        }
        if (n.getChild("PropertyName") && text(c.at(-1)!) === "itemsize") {
          const type = value(c[0], e);
          if (typeof type === "string" && widths.has(type)) return widths.get(type)!;
          return fail(n, "Cannot determine the byte width of " + text(c[0]) + ".");
        }
        if (n.getChild("PropertyName") && Object.hasOwn(inputs, s)) return inputs[s];
        const sub = n.getChild("Subscript");
        if (!sub) break;
        const parts = items(sub);
        if (!parts.length || parts.some((part) => part.length !== 1 || part[0].name === ":")) break;
        const a = value(c[0], e);
        if (!a || typeof a !== "object") break;
        let idx = num(parts[0][0], e);
        if (parts.length > 1) {
          if (Array.isArray(a) || parts.length !== a.shape.length) break;
          for (const [axis, part] of parts.entries()) {
            const coord = axis ? num(part[0], e) : idx;
            if (coord < 0 || coord >= a.shape[axis]) return fail(n, "Control index out of bounds for " + s);
            if (axis) idx = idx * a.shape[axis] + coord;
          }
        }
        if (!Array.isArray(a) && hooks.read) {
          if (parts.length !== a.shape.length || idx < 0 || idx >= product(a.shape))
            fail(n, "Expected a valid scalar index for " + s);
          const element = hooks.read(n, a, idx);
          if (element !== undefined) return element;
        }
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
    return v && typeof v === "object" && !Array.isArray(v) ? v : fail(n, "Expected a tensor.");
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
    let call =
      n.getChild("CallExpression") ??
      n.getChild("ParenthesizedExpression")?.getChild("ConditionalExpression");
    if (call?.name === "ConditionalExpression") {
      const options = children(call);
      call = num(options[2], e) ? options[0] : options[4];
    }
    if (call?.name !== "CallExpression") return fail(n, "Expected range or T.Serial.");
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
      pos.length > (["T.serial", "T.Serial", "range"].includes(op) ? 3 : 2) ||
      (kw.size &&
        !(pipelined && kw.size === 1 && kw.has("num_stages")) &&
        !(op.toLowerCase() === "t.unroll" && kw.size === 1 && kw.has("explicit")))
    )
      fail(n, "Unsupported loop " + op + ". Use a serial range with a positive step.");
    if (kw.has("num_stages") && num(kw.get("num_stages")!, e) < 0) fail(n, "Invalid pipeline depth.");
    const start = pos.length >= 2 ? num(pos[0], e) : 0,
      end = num(pos.length === 1 ? pos[0] : pos[1], e),
      step = pos.length === 3 ? num(pos[2], e) : 1;
    if (step <= 0) fail(n, "Expected a positive loop step.");
    return { start, end, step, id: text(n.getChild("VariableName")!), pipelined, offset };
  }
  function persistent(n: Node, e: Env) {
    const call = n.getChild("CallExpression");
    if (!call || text(call.firstChild!) !== "T.Persistent") return;
    const { pos, kw } = argumentsOf(file, call);
    if (pos.length !== 3 || [...kw.keys()].some((k) => !["group_size", "num_stages"].includes(k)))
      return fail(
        n,
        "Expected T.Persistent(domain, wave_size, index) with optional group_size and num_stages.",
      );
    const shape = value(pos[0], e),
      wave = num(pos[1], e),
      index = num(pos[2], e);
    const ids = n
      .getChildren("VariableName")
      .filter((c) => c.from < call.from)
      .map(text);
    const group = kw.has("group_size") ? num(kw.get("group_size")!, e) : 8;
    const stages = kw.has("num_stages") ? num(kw.get("num_stages")!, e) : 0;
    if (
      !Array.isArray(shape) ||
      !shape.length ||
      shape.length !== ids.length ||
      shape.some((x) => x < 1) ||
      group < 1 ||
      wave < 1 ||
      index < 0 ||
      index >= wave ||
      stages < 0
    )
      return fail(n, "Check persistent domain, worker index, grouping and pipeline depth.");
    const last = shape.at(-1)!,
      width = Math.min(group, last);
    const outer = product(shape.slice(0, -1));
    const padded = Math.ceil(last / width) * width * outer;
    if (!Number.isSafeInteger(padded)) return fail(n, "Persistent domain exceeds safe range.");
    const bind = (at: number) => {
      let groupIndex = Math.floor(at / width);
      for (let j = ids.length - 2; j >= 0; j--) {
        e.set(ids[j], groupIndex % shape[j]);
        groupIndex = Math.floor(groupIndex / shape[j]);
      }
      const tail = groupIndex * width + (at % width);
      e.set(ids.at(-1)!, tail);
      return tail < last;
    };
    return { start: index, end: padded, step: wave, id: "wave", pipelined: stages > 0, offset: false, bind };
  }
  return { value, num, tensor, region, loop, persistent, tick, hooks };
}
