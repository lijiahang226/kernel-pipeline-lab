import { assignment, body, children, items, params, walk, type Node } from "./python.ts";
import {
  argumentsOf,
  expressions,
  product,
  widths,
  type Env,
  type Inputs,
  type Value,
  type Tensor,
} from "./expressions.ts";
import type { CrossInputs, CrossBundle } from "./cross-input.ts";
import { scheduleCross, type CrossSite } from "./cross-schedule.ts";
import { ratesFor, type Rates } from "../viewer/estimate.ts";
import type { Chip } from "./source-settings.ts";

function pipeOf(s: string) {
  const key = s.replace(/^PIPE_/, "");
  return key === "M" ? "CUBE" : key === "V" ? "VECTOR" : key === "FIX" ? "FIXP" : key;
}
export function simulateCross(
  bundle: CrossBundle,
  inputs: CrossInputs,
  chip: Chip,
  block = 0,
  overrides?: Partial<Rates>,
  suggestControls = false,
) {
  const { file, k, where } = bundle;
  const { text, fail } = file;
  const root: Env = new Map(),
    plain: Inputs = Object.create(null);
  const sequences = new Map<string, { sequence: number; patch?: Record<string, number> }>();
  for (const [key, v] of Object.entries(inputs)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      if (!Number.isSafeInteger(v.sequence)) throw Error("Expected a sequence start for " + key);
      sequences.set(key, v);
    } else {
      const item = typeof v === "boolean" ? Number(v) : v;
      root.set(key, item);
      if (item !== null) plain[key] = item;
    }
  }
  const { value, num, region, tensor, loop, hooks, tick } = expressions(file, plain);
  const sites: CrossSite[] = [],
    stores = new Map<string, { v: number; id: number; reused: boolean }>(),
    lastWrite = new Map<string, number>();
  const publications: { writer: number; gate: number; node: Node }[] = [];
  const scenarios = new Set<string>();
  let vectorScope = false,
    blocks = 0,
    core = "",
    depth = 0,
    serial = 0;
  const cubes: (() => void)[] = [];
  const rawHelpers = new Map<string, Node>();
  let top = k.entry;
  while (top.parent) top = top.parent;
  for (const n of children(top))
    if (n.name === "FunctionDefinition") rawHelpers.set(text(n.getChild("VariableName")!), n);
  const cell = (t: Tensor, i: number) => (t.space === "GM" ? "" : core) + ":" + t.id + ":" + i;
  hooks.read = (n, t, i) => {
    const saved = stores.get(cell(t, i));
    if (saved) {
      const owner = sites[saved.id].core;
      if (owner !== core) {
        const gate = sites.findLastIndex(
          (s) => s.core === core && s.kind === "wait" && s.pipe === "S" && s.cross,
        );
        if (gate < 0 || saved.reused)
          return fail(n, "Expected a single published scalar and a cross-core scalar wait.");
        publications.push({ writer: saved.id, gate, node: n });
      }
      return saved.v;
    }
    if (suggestControls && t.space === "UB" && !Object.hasOwn(inputs, t.name) && !sequences.has(t.name)) {
      sequences.set(t.name, { sequence: 0 });
    }
    const seq = sequences.get(t.name);
    const arr = plain[t.name];
    const v = seq ? (seq.patch?.[i] ?? seq.sequence + i) : Array.isArray(arr) ? arr[i] : undefined;
    if (v === undefined || !Number.isSafeInteger(v))
      return fail(
        n,
        "Provide " + t.name + "[" + i + "] in scenario inputs (flat integer array or sequence).",
        t.name,
      );
    if (t.space !== "GM") scenarios.add(t.name);
    return v;
  };
  function emit(
    n: Node,
    kind: CrossSite["kind"],
    pipe: string,
    label: string,
    work = 0,
    extra: Partial<CrossSite> = {},
  ) {
    if (!core) return fail(n, "Expected a Cube or Vector scope.");
    if (sites.length >= 8192) fail(n, "Block exceeds 8,192 events. Reduce the launch size.");
    const { line, name } = where(n.from);
    return sites.push({ core, kind, pipe, label, line, path: name, work, ...extra }) - 1;
  }
  const definitions = new Map<string, Node>();
  function dimensionError(name: string, shape: Node, axis: number, actual: number, e: Env) {
    const dim = ["TupleExpression", "ArrayExpression"].includes(shape.name)
      ? (items(shape)[axis]?.[0] ?? shape)
      : shape;
    const keys = new Set<string>();
    const collect = (n: Node) => {
      if (n.name === "VariableName" && typeof e.get(text(n)) === "number") keys.add(text(n));
    };
    walk(dim, collect);
    for (const key of keys) {
      if (keys.size >= 12) break;
      const rhs = definitions.get(key);
      if (rhs) walk(rhs, collect);
    }
    const values = [...keys].filter((key) => key !== text(dim)).slice(0, 12);
    const detail = values.map((key) => key + " = " + String(e.get(key))).join(", ");
    return fail(
      dim,
      name +
        ".shape[" +
        axis +
        "] must be a positive integer. " +
        text(dim) +
        " = " +
        actual +
        (detail ? " (" + detail + ")" : ""),
      [...keys].find((key) => Object.hasOwn(inputs, key)),
      definitions,
    );
  }
  function allocate(name: string, n: Node, e: Env) {
    const { op, pos, kw } = argumentsOf(file, n);
    const view = op === "T.view" || op === "T.reshape";
    const src = kw.get("src") ?? pos[0];
    if (view && !src) return fail(n, "Missing source buffer for " + name);
    const alias = view ? tensor(src, e) : undefined;
    const shapeNode = kw.get("shape") ?? pos[view ? 1 : 0];
    const shape = shapeNode && shapeNode.name !== "None" ? value(shapeNode, e) : alias?.shape;
    if (!Array.isArray(shape) || !shape.length)
      return fail(shapeNode ?? n, "Expected a non-empty shape for " + name);
    const axis = shape.findIndex((d) => !Number.isSafeInteger(d) || d <= 0);
    if (axis >= 0) return dimensionError(name, shapeNode ?? n, axis, shape[axis], e);
    const source = kw.get("data")?.firstChild;
    const original = alias ?? (source ? tensor(source, e) : null);
    const dtypeNode = kw.get("dtype") ?? pos[op === "T.StridedTensor" || view ? 2 : 1];
    const dtype = dtypeNode && dtypeNode.name !== "None" ? String(value(dtypeNode, e)) : alias?.dtype;
    if (!dtype) return fail(dtypeNode ?? n, "Missing data type for " + name);
    const width = widths.get(dtype);
    if (!width) return fail(dtypeNode ?? n, "Unsupported data type " + dtype + " for " + name);
    if (op === "T.StridedTensor") {
      const arg = kw.get("strides") ?? pos[1];
      if (!arg) return fail(n, "Missing strides for " + name);
      const strides = value(arg, e);
      if (!Array.isArray(strides) || shape.length !== strides.length)
        return fail(arg, "Check the stride rank of " + name);
      for (let i = strides.length - 1; i >= 0; i--) {
        const min = original ? 0 : i === strides.length - 1 ? 1 : strides[i + 1] * shape[i + 1];
        if (!Number.isSafeInteger(strides[i]) || strides[i] < min) {
          const tuple = definitions.get(text(arg)) ?? arg;
          const dim = items(tuple)[i]?.[0] ?? arg;
          return fail(
            dim,
            name + ".strides[" + i + "] must be at least " + min + ". Got " + strides[i] + ".",
            text(dim),
            definitions,
          );
        }
      }
      // A view of existing storage can expose overlapping windows without allocating them twice.
      const end = 1 + strides.reduce((offset, step, i) => offset + (shape[i] - 1) * step, 0);
      if (!Number.isSafeInteger(end * width) || (original && end * width > original.bytes))
        return fail(arg, "The strided view of " + name + " exceeds its backing storage.");
    }
    const bytes = product(shape) * width;
    if (!Number.isSafeInteger(bytes))
      return fail(shapeNode ?? n, "Buffer size exceeds the safe range for " + name);
    if (alias && bytes !== alias.bytes)
      return fail(
        shapeNode ?? dtypeNode ?? n,
        op +
          " must preserve storage. " +
          name +
          " needs " +
          bytes +
          " bytes (" +
          shape.join(" × ") +
          " " +
          dtype +
          "), but " +
          alias.name +
          " has " +
          alias.bytes +
          " bytes.",
      );
    const space =
      original?.space ??
      (op.startsWith("T.alloc_") ? op.slice(8).toUpperCase().replace("SHARED", "UB") : "GM");
    const t = {
      name,
      id: original?.id ?? String(++serial),
      space,
      dtype,
      shape,
      bytes,
    };
    e.set(name, t);
  }
  function assign(n: Node, e: Env) {
    const { left, right } = assignment(n);
    if (left.length !== 1 || right.length !== 1) return fail(n, "Expected one target.");
    const name = text(left[0]);
    let rhs = right[0];
    if (rhs.name === "ConditionalExpression") {
      const c = children(rhs);
      rhs = num(c[2], e) ? c[0] : c[4];
    }
    const op = rhs.name === "CallExpression" ? text(rhs.firstChild!) : "";
    if (op === "T.dynamic" && root.has(name)) {
      e.set(name, root.get(name)!);
      return;
    }
    if (/^T\.(?:alloc_(?:l1|l0[abc]|shared|ub|local)|Tensor|StridedTensor|reshape|view)$/.test(op))
      return allocate(name, rhs, e);
    if (left[0].getChild("Subscript")) {
      const { t, start, extent } = region(left[0], e);
      if (product(extent) !== 1) return fail(n, "Expected a scalar store.");
      const idx = start.reduce((sum, j, i) => sum * t.shape[i] + j, 0);
      const v = value(rhs, e);
      if (typeof v !== "number") return fail(n, "Expected a scalar value.");
      const id = emit(n, "scalar", "S", "Store " + t.name);
      const address = cell(t, idx);
      stores.set(address, { v, id, reused: stores.has(address) });
    } else {
      e.set(name, value(rhs, e));
      if (e === root) definitions.set(name, rhs);
    }
  }
  function bind(n: Node, e: Env, fn: Node, read: (a: Node) => Value) {
    const { pos, kw } = argumentsOf(file, n);
    const inner = new Map(e);
    const formals = params(fn);
    if (pos.length > formals.length) fail(n, "Extra macro arguments.");
    for (const [i, p] of formals.entries()) {
      const key = text(p[0]),
        arg = pos[i] ?? kw.get(key) ?? (p.some((x) => x.name === "AssignOp") ? p.at(-1) : undefined);
      if (!arg) return fail(n, "Missing macro argument " + key);
      inner.set(key, read(arg));
    }
    return inner;
  }
  function invoke(n: Node, e: Env, fn: Node): Value | undefined {
    if (++depth > 32) fail(n, "Macro nesting limit reached.");
    try {
      return visit(
        body(fn),
        bind(n, e, fn, (a) => value(a, e)),
      );
    } finally {
      depth--;
    }
  }
  hooks.macro = (n, e, op) => {
    const fn = k.macros.get(op);
    if (fn) return invoke(n, e, fn);
  };
  function branch(n: Node, e: Env) {
    const c = children(n);
    for (let i = 0; i < c.length; i += 3) {
      if (c[i].name === "else") return c[i + 1];
      if (num(c[i + 1], e)) return c[i + 2];
    }
  }

  function vector(n: Node, e: Env, simt: boolean) {
    // Vector registers are opaque. Evaluate scalar loop bounds and count issue work in each selected body.
    const unknown = Symbol("register");
    const scalar = (node: Node, env: Env): Value => {
      let opaque = false;
      walk(node, (c) => {
        if (
          c.name === "CallExpression" ||
          (c.name === "MemberExpression" && c.getChild("Subscript") && !text(c).includes(".shape[")) ||
          (c.name === "VariableName" && env.get(text(c)) === unknown)
        )
          opaque = true;
      });
      return opaque ? unknown : value(node, env);
    };
    function count(node: Node, env: Env, level: number): number {
      if (node.name === "CallExpression" || node.name === "Body") tick(node);
      if (level > 64) return fail(node, "Vector expansion limit reached.");
      if (node.name === "ForStatement") {
        const call = node.getChild("CallExpression")!;
        if (text(call.firstChild!) === "T.Parallel") {
          const size = product(argumentsOf(file, call).pos.map((x) => num(x, env)));
          const inner = new Map(env);
          for (const id of node.getChildren("VariableName")) inner.set(text(id), unknown);
          return size * count(body(node), inner, level + 1);
        }
        const { start, end, step, id } = loop(node, env);
        let total = 0;
        for (let i = start; i < end; i += step) {
          env.set(id, i);
          total += count(body(node), env, level + 1);
        }
        return total;
      }
      if (node.name === "IfStatement") {
        const selected = branch(node, env);
        return selected ? count(selected, env, level + 1) : 0;
      }
      if (node.name === "WhileStatement") return fail(node, "Unbounded vector loop.");
      if (node.name === "AssignStatement") {
        const { left, right } = assignment(node);
        const work = right.reduce((sum, x) => sum + count(x, env, level + 1), 0);
        if (left.length === 1 && left[0].name === "VariableName")
          env.set(text(left[0]), scalar(right[0], env));
        else if (left.length > 1) for (const id of left) env.set(text(id), unknown);
        return simt ? Math.max(1, work) : work;
      }
      if (!node.firstChild || node.name === "MemberExpression") return 0;
      let cost = 0;
      if (node.name === "CallExpression") {
        const op = text(node.firstChild!);
        const fn = k.macros.get(op) ?? rawHelpers.get(op);
        if (fn)
          cost = count(
            body(fn),
            bind(node, env, fn, (x) => scalar(x, env)),
            level + 1,
          );
        else if (/^T\.(simd|vmi)\./.test(op))
          cost = 64 * (/exp|log|sqrt/.test(op) ? 4 : /mla|madd/.test(op) ? 2 : 1);
        else if (
          !/^T\.(?:cast|Cast|exp|float32|int32|reinterpret|max|min|if_then_else|alloc_var|sigmoid|sqrt|log|abs|rsqrt)$/.test(
            op,
          )
        )
          return fail(node, "Unsupported vector call " + op);
        else cost = simt ? (/exp|log|sqrt/.test(op) ? 4 : 1) : 0;
      }
      if (simt && node.name === "BinaryExpression") cost++;
      return cost + children(node).reduce((sum, c) => sum + count(c, env, level + 1), 0);
    }
    const work = count(body(n), new Map(e), 0);
    if (work) emit(n, "vector", "VECTOR", simt ? "SIMT" : "SIMD", work);
  }
  function action(n: Node, e: Env) {
    const { op, pos, kw } = argumentsOf(file, n);
    const fn = k.macros.get(op);
    if (fn) {
      invoke(n, e, fn);
      return;
    }
    if (op === "T.annotate_layout") return;
    if (op === "T.ascend_pipe_barrier") {
      const pipe = pipeOf(String(value(pos[0], e)));
      emit(n, pipe === "ALL" ? "barrier" : "scalar", pipe, "Barrier");
      return;
    }
    const flag = /^T\.ascend_(cross_core_)?(set|wait)_flag$/.exec(op);
    if (flag) {
      const cross = !!flag[1],
        kind = flag[2] === "wait" ? "wait" : "set";
      const channel = String(value(pos[cross ? 1 : 0], e)),
        id = num(pos[cross ? 2 : 1], e);
      const endpoint = cross ? channel : channel.split("_")[kind === "wait" ? 1 : 0];
      if (!endpoint || id < 0) return fail(n, "Invalid flag or pipe.");
      if (!["S", "CUBE", "VECTOR", "MTE1", "MTE2", "MTE3", "FIXP"].includes(pipeOf(endpoint)))
        return fail(n, "Unknown synchronization pipe " + endpoint);
      const key = (cross ? num(pos[0], e) : channel) + "/" + id;
      emit(n, kind, pipeOf(endpoint), kind + " " + key, 0, { flag: key, cross });
      return;
    }
    if (op !== "T.gemm" && op !== "T.copy" && op !== "T.dual_copy")
      return fail(n, "Unknown operation " + op + ". Add the imported .py helper if needed.");
    const a = region(pos[0], e),
      b = region(pos[1], e);
    const key = (t: Tensor) => core + ":" + t.id;
    const required = (...args: Tensor[]) =>
      args.flatMap((t) => (lastWrite.has(key(t)) ? [lastWrite.get(key(t))!] : []));
    if (op === "T.gemm") {
      const c = region(pos[2], e);
      const size = (name: string, shape: number[], axis: number) =>
        shape.at(kw.has(name) && num(kw.get(name)!, e) ? -3 - axis : axis)!;
      const m = size("transpose_A", a.extent, -2),
        depth = size("transpose_A", a.extent, -1),
        cols = size("transpose_B", b.extent, -1);
      if (!m || !depth || !cols || depth !== size("transpose_B", b.extent, -2))
        return fail(n, "Invalid GEMM dimensions.");
      let after = required(a.t, b.t);
      const load = (a.t.space === "L1" ? a.bytes : 0) + (b.t.space === "L1" ? b.bytes : 0);
      if (load) after = [emit(n, "move", "MTE1", "Stage GEMM inputs", load, { after })];
      if (!["float32", "float16", "bfloat16"].includes(a.t.dtype))
        return fail(n, "Unsupported Cube input type.");
      const id = emit(
        n,
        "cube",
        "CUBE",
        "GEMM " + m + "×" + cols + "×" + depth,
        2 * m * cols * depth * (a.t.dtype === "float32" ? 2 : 1),
        { after },
      );
      lastWrite.set(key(c.t), id);
    } else {
      const from = a.t.space,
        to = b.t.space;
      const pipe =
        from === "GM"
          ? "MTE2"
          : from === "L0C"
            ? "FIXP"
            : to === "GM" || to === "L1"
              ? "MTE3"
              : from === "L1"
                ? "MTE1"
                : "VECTOR";
      const gm = from === "GM" || to === "GM";
      const id = emit(
        n,
        gm ? "gm" : "move",
        pipe,
        a.t.name + " → " + b.t.name,
        to === "GM" ? b.bytes : a.bytes,
        { after: required(a.t) },
      );
      if (to !== "GM") lastWrite.set(key(b.t), id);
    }
  }

  function scope(n: Node, e: Env) {
    const { op, pos } = argumentsOf(file, n.getChild("CallExpression")!);
    const id = n.getChild("VariableName");
    const launch = (i: number) => {
      const inner = new Map(e);
      if (id) inner.set(text(id), i);
      visit(body(n), inner);
    };
    if (op === "T.Kernel") {
      if (blocks || pos.length !== 1) fail(n, "Select a single one-dimensional launch.");
      blocks = num(pos[0], e);
      if (!Number.isSafeInteger(block) || block < 0 || block >= blocks)
        fail(n, "Choose a block from 0 to " + (blocks - 1) + ".");
      launch(block);
    } else if (op === "T.Cube") {
      const snapshot = new Map(e);
      cubes.push(() => {
        core = "Cube";
        visit(body(n), snapshot);
        core = "";
      });
    } else if (op === "T.Vector") {
      vectorScope = true;
      const lanes = pos.length ? num(pos[0], e) : 2;
      if (lanes < 1 || lanes > 8) fail(n, "Expected 1–8 vector workers.");
      for (let i = 0; i < lanes; i++) {
        core = "Vector " + i;
        launch(i);
      }
      core = "";
    } else if (op === "T.SimdVF" || op === "T.SimtVF") vector(n, e, op === "T.SimtVF");
    else fail(n, "Unsupported scope " + op);
  }
  function visit(node: Node, e: Env): Value | undefined {
    for (const n of children(node)) {
      tick(n);
      switch (n.name) {
        case ":":
        case "PassStatement":
          break;
        case "AssignStatement":
          assign(n, e);
          break;
        case "UpdateStatement": {
          const [id, op, rhs] = children(n);
          const a = num(id, e),
            b = num(rhs, e);
          const result =
            text(op) === "-=" ? a - b : text(op) === "+=" ? a + b : text(op) === "*=" ? a * b : NaN;
          if (!Number.isSafeInteger(result)) fail(n, "Invalid scalar update.");
          e.set(text(id), result);
          break;
        }
        case "ExpressionStatement":
          if (n.firstChild!.name === "String") break;
          if (n.firstChild!.name !== "CallExpression") return fail(n, "Expected a call.");
          action(n.firstChild!, e);
          break;
        case "WithStatement":
          scope(n, e);
          break;
        case "IfStatement": {
          const selected = branch(n, e);
          if (selected) {
            const v = visit(selected, e);
            if (v !== undefined) return v;
          }
          break;
        }
        case "WhileStatement": {
          const test = children(n)[1];
          while (num(test, e)) {
            tick(n);
            const v = visit(body(n), e);
            if (v !== undefined) return v;
          }
          break;
        }
        case "ForStatement": {
          const iterable = children(n)[3];
          if (iterable.name === "MemberExpression") {
            const items = value(iterable, e);
            if (!Array.isArray(items)) return fail(n, "Expected a shape.");
            for (const i of items) {
              e.set(text(n.getChild("VariableName")!), i);
              const v = visit(body(n), e);
              if (v !== undefined) return v;
            }
          } else {
            const { start, end, step, id } = loop(n, e);
            for (let i = start; i < end; i += step) {
              tick(n);
              e.set(id, i);
              const v = visit(body(n), e);
              if (v !== undefined) return v;
            }
          }
          break;
        }
        case "ReturnStatement":
          return value(n.lastChild!, e);
        default:
          fail(n, "Unsupported " + n.name);
      }
    }
  }
  const imported: string[] = [];
  for (const n of k.constants) {
    assign(n, root);
    if (where(n.from).name) {
      const key = text(assignment(n).left[0]);
      const v = root.get(key);
      if (typeof v === "number" || typeof v === "string") imported.push(key + " = " + v);
    }
  }
  const tensors: { dtype: string; shape: number[] }[] = [];
  for (const p of params(k.entry)) {
    const decl = p.find((x) => x.name === "TypeDef")?.getChild("CallExpression");
    if (decl) {
      allocate(text(p[0]), decl, root);
      const { dtype, shape } = tensor(p[0], root);
      tensors.push({ dtype, shape });
    }
  }
  visit(body(k.entry), root);
  // Resolve scalar mailbox values written in the vector branch before expanding Cube.
  // The graph, not this expansion order, determines when either side can run.
  for (const run of cubes) run();
  if (!blocks || !cubes.length || !vectorScope) throw Error("Expected a split Cube and Vector launch.");
  const rates = ratesFor(chip, overrides);
  const result = scheduleCross(sites, rates, { allowIdle: true });
  for (const { writer, gate, node } of publications) {
    if (
      !result.steps[gate].signals.some(
        (id) => id > writer && sites[id].core === sites[writer].core && sites[id].pipe === "S",
      )
    )
      fail(node, "The scalar wait has no matching publication after the store.");
  }
  return { ...result, block, blocks, chip, rates, tensors, imported, scenarios: [...scenarios] };
}
export type CrossResult = ReturnType<typeof simulateCross>;
