import { assignment, body, children, items, params, type Node, type SourceFile } from "./python.ts";
import { argumentsOf, product, type Env, type Tensor, type expressions } from "./expressions.ts";
import type { Instruction, VectorProgram, Unit } from "../viewer/vector.ts";

type Ptr = { t: Tensor; base?: number };
type Ref = {
  id?: number;
  lanes?: number;
  mask?: number;
  grouped?: boolean;
  ptr?: Ptr;
  constant?: number;
  step?: number;
  pair?: boolean;
};
const vmi = new Set(
  "create_mask vabs vadd vadds vsub vaxpy vbrc vchist vcadd vcmax vcmin vcmp vci vcmps vcvt vdiv vdhist vdintlv vexp vexpdif vgather vintlv vinterpret_cast vln vlrelu vload vmax vmaxs vmin vmins vmul vmula vmull vmuls vneg vnot vor vprelu vscatter vsel vselr vshl vshls vshr vshrs vstore vrelu vxor vand vsqrt vzip vunzip".split(
    " ",
  ),
);
const reductions = /^v(c(g|p)?(add|max|min)|[cd]hist)$|^[dc]histv2$/;
const shuffle = /^v(brc|dupv?|[d]?intlv|u?n?zip|u?n?pack|selr?|u?sqz|ci)$/;
const predicates =
  /^(?:create_mask|pset|pge|update_mask|p(?:and|or|xor|not|sel|pack|unpack|intlv|dintlv)|vcmps?)$/;
const unique = <T>(a: T[]) => [...new Set(a)];
const isTensor = (x: unknown): x is Tensor =>
  !!x && typeof x === "object" && !Array.isArray(x) && "shape" in x;
const maxInstructions = 16384;
export function vectorTrace(
  file: SourceFile,
  scope: Node,
  env: Env,
  expr: ReturnType<typeof expressions>,
  resolve: (t: Tensor, slot: number | undefined, n: Node) => Tensor,
  dialect: VectorProgram["dialect"],
  macros: ReadonlyMap<string, Node> = new Map(),
) {
  const { text, fail, line } = file,
    { num, value, loop, tick } = expr;
  let e = new Map(env),
    regs = new Map<string, Ref>(),
    arrays = new Map<string, number[]>(),
    mutable = new Set<string>();
  const code: Instruction[] = [],
    loads = new Set<string>(),
    stores = new Set<string>(),
    notes = new Set<string>(),
    path: string[] = [];
  let work = 0,
    parallel = 0,
    parallelIndex = "",
    threads = 1;
  const threadIds = new Set<string>();
  const defined = new Map<string, number[][]>();
  const binding = scope.getChildren("CallExpression").find((c) => text(c.firstChild!) === "T.SimtVF");
  if (binding && /\bT\.get_thread_binding\b/.test(text(scope))) {
    const { pos, kw } = argumentsOf(file, binding);
    const countArg = kw.get("threads") ?? pos[0];
    if (!countArg) return fail(scope, "Missing thread count.");
    threads = count(scope, num(countArg, e));
    notes.add("SIMT operations grouped by thread extent");
  }
  const tensorOf = (n: Node) => e.get(text(n.getChild("Subscript") ? n.firstChild! : n));
  const optional = (n?: Node) => {
    if (!n) return;
    try {
      return num(n, e);
    } catch (err) {
      if ((err as Error).message.includes("Expansion limit")) throw err;
    }
  };
  function count(n: Node, x: number) {
    if (!Number.isSafeInteger(x) || x <= 0 || x > 16777216) fail(n, "Invalid Vector extent.");
    return x;
  }
  function ramp(n: Node) {
    const sub = n.getChild("Subscript");
    if (!sub) return;
    const segments = items(sub),
      call = segments.at(-1)?.[0];
    if (!call || call.name !== "CallExpression" || text(call.firstChild!) !== "T.Ramp") return;
    const { pos } = argumentsOf(file, call);
    if (pos.length !== 3) return fail(n, "Expected Ramp base, stride and size.");
    return { base: optional(pos[0]), stride: num(pos[1], e), size: count(n, num(pos[2], e)) };
  }
  function address(n: Node): Ptr {
    if (!n) return fail(scope, "Missing Vector address.");
    const ptr = regs.get(text(n))?.ptr;
    if (ptr) return ptr;
    if (n.name === "CallExpression") {
      const { op, pos } = argumentsOf(file, n);
      if (["T.access_ptr", "T.address_of", "T.simd.make_ubuf_ptr"].includes(op)) return address(pos[0]);
    }
    const t = tensorOf(n);
    if (!isTensor(t) || t.space !== "UB") return fail(n, "Expected a UB address.");
    const idx = n.getChild("Subscript");
    const indices = idx ? items(idx).map(([v]) => v) : [];
    const selected = resolve(t, optional(indices[0]), n);
    if (selected !== t) indices.shift();
    if (indices.length > selected.shape.length) return fail(n, "Too many Vector indices.");
    const vector = ramp(n);
    if (threads > 1 || (vector && vector.stride !== 1)) return { t: selected };
    let base = 0;
    for (const [j, dim] of selected.shape.entries()) {
      const index = indices[j],
        x = !index
          ? 0
          : vector && j === indices.length - 1
            ? vector.base
            : parallel && text(index) === parallelIndex
              ? 0
              : optional(index);
      if (x === undefined) return { t: selected };
      if (x < 0 || x >= dim) {
        notes.add("Address outside declared extent");
        return { t: selected };
      }
      base = base * dim + x;
    }
    if (parallel && (indices.length !== 1 || text(indices[0]) !== parallelIndex)) return { t: selected };
    return { t: selected, base };
  }
  function emit(
    n: Node,
    op: string,
    unit: Unit,
    refs: Ref[],
    lanes?: number,
    active?: number,
    extra?: Partial<Instruction>,
  ): Ref {
    if (code.length >= maxInstructions) fail(n, "Vector scope exceeds " + maxInstructions + " instructions.");
    const id = code.length,
      inputs = unique(refs.flatMap((r) => (r.id === undefined ? [] : [r.id])));
    if (lanes !== undefined) count(n, lanes);
    const item: Instruction = { op, unit, line: line(n), inputs, ...extra };
    if (lanes !== undefined) {
      item.lanes = lanes;
      if (active !== undefined && active !== lanes)
        item.active = active >= 0 && active <= lanes ? active : -1;
    }
    if (path.length) item.path = path.join(" · ").slice(0, 128);
    code.push(item);
    work += (lanes ?? 64) * (op === "vexp" ? 4 : op === "vmula" ? 2 : 1);
    return { id, lanes };
  }
  function mem(
    n: Node,
    op: string,
    ptr: Ptr,
    store: boolean,
    refs: Ref[],
    lanes: number | undefined,
    mask?: Ref,
    offset: number | undefined = 0,
    indices?: Ref,
    opaque = false,
    repeat = 1,
  ) {
    const { t, base } = ptr,
      bytes = t.bytes / product(t.shape);
    const active = mask?.mask ?? lanes;
    const valid = active !== undefined && active >= 0 && (!lanes || active <= lanes);
    const extra: Partial<Instruction> = { ub: t.id };
    if (valid && !opaque) {
      const len = active * bytes * repeat;
      if (!Number.isSafeInteger(len)) return fail(n, "Vector extent exceeds safe range.");
      extra.bytes = len;
      if (
        base !== undefined &&
        Number.isSafeInteger(offset) &&
        (!indices || indices.constant !== undefined) &&
        !mask?.grouped
      ) {
        const start = (base + offset + (indices?.constant ?? 0)) * bytes;
        const span = indices?.step === 0 && active > 0 ? bytes : len;
        if (start >= 0 && start + span <= t.bytes) {
          extra.offset = start;
          extra.span = span;
        } else notes.add("Access crosses the declared UB extent");
      }
    }
    if (extra.offset === undefined) notes.add("Unknown UB ranges use whole-buffer ordering");
    const written = defined.get(t.id) ?? [];
    if (store) {
      stores.add(t.id);
      if (extra.offset !== undefined && extra.span) {
        const start = extra.offset,
          stop = start + extra.span;
        const merged = written.filter(([l, r]) => r < start || l > stop);
        let lo = start,
          hi = stop;
        for (const [l, r] of written)
          if (l <= stop && start <= r) {
            lo = Math.min(lo, l);
            hi = Math.max(hi, r);
          }
        merged.push([lo, hi]);
        defined.set(t.id, merged);
      }
    } else if (
      !written.some(
        ([l, r]) =>
          l <= (extra.offset ?? 0) &&
          r >= (extra.offset === undefined ? t.bytes : extra.offset + extra.span!),
      )
    )
      loads.add(t.id);
    return emit(n, op, store ? "Store" : "Load", refs, lanes, active, extra);
  }
  function key(n: Node) {
    const sub = n.getChild("Subscript");
    if (!sub) return text(n);
    const id = text(n.firstChild!),
      shape = arrays.get(id);
    const indexes = items(sub).map(([v]) => num(v, e));
    if (shape && (indexes.length !== shape.length || indexes.some((v, i) => v < 0 || v >= shape[i])))
      fail(n, "Register index out of bounds.");
    return id + "[" + indexes.join(",") + "]";
  }
  function registerRange(n: Node) {
    if (!n.getChild("Subscript")) return;
    const id = text(n.firstChild!),
      shape = arrays.get(id),
      v = ramp(n);
    if (!shape || !v) return;
    const base = v.base;
    if (base === undefined || shape.length !== 1 || v.size > 256)
      return fail(n, "Expected static register range.");
    return Array.from({ length: v.size }, (_, i) => {
      const j = base + i * v.stride;
      if (j < 0 || j >= shape[0]) return fail(n, "Register range out of bounds.");
      return id + "[" + j + "]";
    });
  }
  function ref(n: Node): Ref {
    tick(n);
    const s = text(n),
      c = children(n);
    if (n.name === "ParenthesizedExpression") return ref(c[1]);
    if (n.name === "VariableName") {
      const r = regs.get(s);
      if (r) return r;
      if (mutable.has(s)) fail(n, "Read before register definition.");
      return { constant: optional(n) };
    }
    if (n.name === "MemberExpression" && n.getChild("Subscript")) {
      if (isTensor(tensorOf(n))) {
        const width = parallel || threads * (ramp(n)?.size ?? 1);
        return mem(n, width > 1 ? "load" : "scalar_load", address(n), false, [], width);
      }
      const range = registerRange(n);
      if (range) {
        const args = range.map((id) => regs.get(id) ?? fail(n, "Read before register definition at " + id));
        return emit(
          n,
          "join",
          "Shuffle",
          args,
          args.reduce((total, x) => total + (x.lanes ?? 1), 0),
        );
      }
      const id = key(n),
        found = regs.get(id);
      if (found) return found;
      const a = regs.get(text(n.firstChild!));
      if (a?.pair) return a;
      if (arrays.has(text(n.firstChild!))) fail(n, "Read before register definition at " + id);
      return { constant: optional(n) };
    }
    if (n.name === "ConditionalExpression") return ref(num(c[2], e) ? c[0] : c[4]);
    if (["BinaryExpression", "UnaryExpression"].includes(n.name)) {
      const args = c.length === 3 ? [ref(c[0]), ref(c[2])] : [ref(c[1])];
      if (!args.some((a) => a.id !== undefined || a.lanes !== undefined)) return { constant: optional(n) };
      const op = text(c[c.length === 3 ? 1 : 0]);
      return emit(n, op, "Math", args, parallel || args.find((a) => a.lanes)?.lanes);
    }
    if (n.name !== "CallExpression") return { constant: optional(n) };
    const { op: full, pos, kw } = argumentsOf(file, n),
      op = full.split(".").at(-1)!,
      isVmi = full.startsWith("T.vmi.");
    if (full === "T.get_thread_binding") return { lanes: threads };
    if (full === "T.infinity" && pos.length === 1) return {};
    if (full === "T.Broadcast" || full === "T.extract_lane" || /^T\.(?:u?int|b?float)\d+x\d+$/.test(full)) {
      const width =
        op === "Broadcast" ? num(pos[1], e) : op === "extract_lane" ? 1 : Number(op.split("x")[1]);
      return emit(n, op, "Shuffle", pos.map(ref), width * threads);
    }
    if (["T.access_ptr", "T.address_of", "T.simd.make_ubuf_ptr"].includes(full)) return { ptr: address(n) };
    if (/^T\.(?:u?int(?:8|16|32|64)|b?float(?:16|32|64)|bool)$/.test(full) && pos.length === 1)
      return ref(pos[0]);
    const size = kw.has("size") ? count(n, num(kw.get("size")!, e)) : undefined;
    if (isVmi && !vmi.has(op)) fail(n, "Unsupported VMI operation " + op);
    if (
      !isVmi &&
      !full.startsWith("T.simd.") &&
      !/^T\.(?:reinterpret|cast|Cast|exp|exp2|sqrt|abs|max|min|log|tanh|rsqrt|sigmoid|if_then_else|Select|ceildiv|ceil_div|truncmod)$/.test(
        full,
      )
    )
      fail(n, "Unsupported Vector call " + full);
    const store = /^(vstore|vscatter|vsts?|vst2|vsstb|pst)$/.test(op),
      load = /^(vload|vld2?|vgather[2b]?|pld)$/.test(op);
    const memory = store || load,
      addr = store && (isVmi || op === "vscatter" || op === "vsstb") ? 1 : 0;
    const av = pos.map((v, i) => (memory && i === addr ? {} : ref(v)));
    const opt = new Map<string, Ref>();
    for (const [k, v] of kw)
      if (
        ![
          "size",
          "group",
          "stride",
          "block_stride",
          "dist",
          "extent",
          "mode",
          "pmode",
          "precision",
          "rounding",
          "saturate",
          "loc",
          "ip",
          "order",
          "to_dtype",
        ].includes(k)
      ) {
        if (memory && ["destination", "source", "addr", "base"].includes(k)) continue;
        opt.set(k, ref(v));
      }
    const args = [...av, ...opt.values()],
      m = opt.get("mask") ?? args.find((r) => r.mask !== undefined);
    const first = args.find((r) => r.lanes !== undefined && r.mask === undefined);
    if (memory) {
      const target =
        pos[addr] ?? kw.get(store ? "destination" : "source") ?? kw.get("addr") ?? kw.get("base");
      if (!target) return fail(n, "Missing Vector address.");
      const ptr = address(target);
      const distNode = kw.get("dist") ?? (op === "vld" ? pos[1] : op === "vsts" ? pos[3] : undefined);
      const dist = distNode ? text(distNode) : "";
      const native = 256 / (ptr.t.bytes / product(ptr.t.shape));
      const gather = op.startsWith("vgather"),
        scatter = op === "vscatter";
      const ix = gather ? (av[1] ?? opt.get("offsets")) : scatter ? (av[2] ?? opt.get("offsets")) : undefined;
      const offset =
        kw.get("offset") ??
        (op === "vload" ? pos[1] : op === "vstore" && av[2]?.mask === undefined ? pos[2] : undefined);
      const off = offset && text(offset) !== "None" ? (optional(offset) ?? NaN) : 0;
      if (isVmi && op === "vload" && !size) fail(n, "vload requires size.");
      if (isVmi && op === "vload" && m) fail(n, "vload reads all lanes.");
      if (isVmi && store && (av[0] ?? opt.get("values") ?? opt.get("value"))?.id === undefined)
        fail(n, "Expected a defined vector value to store.");
      if ((gather || scatter) && !ix) fail(n, "Expected vector offsets.");
      const width =
        size ??
        optional(kw.get("extent")) ??
        (store
          ? isVmi
            ? (av[0]?.lanes ?? opt.get("values")?.lanes ?? opt.get("value")?.lanes)
            : av[1]?.lanes
          : ix?.lanes) ??
        (dist.includes("UNPK_B16") ? 64 : native);
      const opaque =
        ["stride", "block_stride", "group", "post_inc", "off"].some((k) => kw.has(k)) ||
        (!isVmi && /^(vscatter|vgather[2b]?|pld|pst|vsstb)$/.test(op)) ||
        !!dist.match(/BRC|BROADCAST|ONEPT/);
      const r = mem(
        n,
        op,
        ptr,
        store,
        args,
        width,
        store || gather ? m : undefined,
        off,
        ix,
        opaque,
        op.endsWith("2") ? 2 : 1,
      );
      if (op === "vsstb") return { ptr: { t: ptr.t } };
      if (op === "vld2" || kw.has("post_inc")) r.pair = true;
      return r;
    }
    if (op === "mem_bar") return emit(n, op, "Fence", args);
    const group =
      kw.has("group") && text(kw.get("group")!) !== "None" ? count(n, num(kw.get("group")!, e)) : 1;
    let width = size ?? first?.lanes ?? (parallel || m?.lanes);
    if (op === "create_mask") {
      if (!size || size % group !== 0) return fail(n, "Expected mask size divisible by group.");
      const active = av[0]?.constant ?? opt.get("active_lanes")?.constant;
      if (active !== undefined && (active < 0 || active * group > size))
        fail(n, "Invalid active lane count.");
      const mask = active === undefined ? -1 : active * group;
      return { ...emit(n, op, "Mask", args, size, mask), mask, grouped: group > 1 };
    }
    if (predicates.test(op)) {
      let mask = -1;
      if (op === "update_mask") {
        width = 2048 / (av[1]?.constant ?? opt.get("width")?.constant ?? 32);
        if (av[0]?.constant !== undefined) mask = Math.min(width, Math.max(0, av[0].constant));
      }
      if ((op === "pset" || op === "pge") && av[0]?.constant) {
        width = 2048 / av[0].constant;
        if ((!pos[1] && !kw.get("dist")) || s.includes("PAT_ALL")) mask = width;
      }
      return { ...emit(n, op, "Mask", args, width, mask), mask };
    }
    if (!width && op === "vdup") {
      const ty = text(pos[1] ?? kw.get("dtype") ?? n);
      const bits = Number(ty.match(/(?:float|int)(8|16|32|64)/)?.[1]);
      if (bits) width = 2048 / bits;
    }
    const unit: Unit = reductions.test(op)
      ? "Reduce"
      : shuffle.test(op)
        ? "Shuffle"
        : /cast|reinterpret|cvt/i.test(op)
          ? "Convert"
          : "Math";
    const r = emit(n, op, unit, args, width, /^vsel/.test(op) ? undefined : m?.mask);
    if (unit === "Reduce" && isVmi) r.lanes = group;
    if (op === "vbrc" || op === "vci") {
      const x = (av[0] ?? opt.get("base") ?? opt.get("value"))?.constant;
      if (x !== undefined && !kw.has("order")) {
        r.constant = x;
        r.step = op === "vci" ? 1 : 0;
      }
    }
    if (["vintlv", "vdintlv", "vunzip", "vmull"].includes(op)) r.pair = true;
    return r;
  }
  function assign(n: Node) {
    const { left, right } = assignment(n);
    if (right.length === 1 && right[0].name === "CallExpression") {
      const { op, pos } = argumentsOf(file, right[0]);
      if (op === "T.get_thread_binding") threadIds.add(text(left[0]));
      if (/^T\.((simd|vmi)\.)?alloc_(local|var)$/.test(op)) {
        const id = text(left[0]);
        mutable.add(id);
        if (op.endsWith("local")) {
          const extent = value(pos[0] ?? fail(n, "Missing register array shape."), e);
          const shape = typeof extent === "number" ? [extent] : extent;
          if (!Array.isArray(shape) || !shape.every((v) => v > 0))
            return fail(n, "Expected register array shape.");
          arrays.set(id, shape);
        }
        return;
      }
    }
    const before = code.length;
    const args = right.map(ref);
    if (left.length !== args.length && !(left.length === 2 && args[0]?.pair))
      fail(n, "Unsupported register assignment.");
    left.forEach((v, i) => {
      let r = args[i] ?? args[0];
      if (i === 1 && args[0].pair && right.length === 1 && right[0].name === "CallExpression") {
        const call = argumentsOf(file, right[0]);
        if (call.kw.has("post_inc")) {
          const ptr = address(call.pos[0]),
            inc = optional(call.kw.get("post_inc"));
          r = {
            ptr: { t: ptr.t, base: ptr.base === undefined || inc === undefined ? undefined : ptr.base + inc },
          };
        }
      }
      if (v.getChild("Subscript") && isTensor(tensorOf(v))) {
        const width = parallel || threads * (ramp(v)?.size ?? 1);
        mem(v, width > 1 ? "store" : "scalar_store", address(v), true, [r], width);
        return;
      }
      const range = registerRange(v);
      if (range) {
        for (const name of range) {
          const item = emit(v, "extract", "Shuffle", [r], r.lanes ? r.lanes / range.length : 1, undefined, {
            mutable: name,
            out: name,
          });
          regs.set(name, item);
        }
        return;
      }
      const id = key(v),
        base = text(v.getChild("Subscript") ? v.firstChild! : v);
      const reg = mutable.has(base);
      if (reg && r.id !== undefined && r.id < before) {
        notes.add("Register copies are logical moves");
        const move = emit(v, "move", "Shuffle", [r], r.lanes);
        regs.set(id, { ...r, ...move });
      } else regs.set(id, r);
      const dest = regs.get(id)!;
      if (dest.id !== undefined && dest.id >= before) {
        const t = code[dest.id];
        if (reg) t.mutable = id.slice(0, 128);
        t.out = (t.out ? t.out + ", " + id : id).slice(0, 128);
      }
      if (dest.constant !== undefined && dest.id === undefined) e.set(id, dest.constant);
      else if (!arrays.has(id)) e.delete(id);
    });
  }
  let macroDepth = 0;
  function invoke(call: Node, macro: Node) {
    const { pos, kw } = argumentsOf(file, call);
    const formal = params(macro);
    if (macroDepth >= 12 || formal.length !== pos.length + kw.size)
      return fail(call, "Check Vector macro arguments or recursion.");
    const bindings = formal.map(([arg], i) => {
      const id = text(arg),
        actual = pos[i] ?? kw.get(id) ?? fail(call, "Missing " + id);
      const source = text(actual),
        scalar = e.get(source),
        shape = arrays.get(source);
      return { id, scalar, source, shape, reg: isTensor(scalar) || shape ? undefined : ref(actual) };
    });
    const outer = { e, regs, arrays, mutable };
    e = new Map(e);
    regs = new Map(regs);
    arrays = new Map(arrays);
    mutable = new Set(mutable);
    for (const { id, scalar, reg, source, shape } of bindings) {
      e.delete(id);
      regs.delete(id);
      arrays.delete(id);
      mutable.delete(id);
      if (shape) {
        arrays.set(id, shape);
        mutable.add(id);
        for (const key of regs.keys()) if (key.startsWith(id + "[")) regs.delete(key);
        for (const [key, v] of outer.regs)
          if (key.startsWith(source + "[")) regs.set(id + key.slice(source.length), v);
      }
      if (scalar !== undefined) e.set(id, scalar);
      else if (reg?.constant !== undefined) e.set(id, reg.constant);
      if (reg) regs.set(id, reg);
    }
    macroDepth++;
    visit(body(macro));
    macroDepth--;
    for (const { id, source, shape } of bindings)
      if (shape)
        for (const [key, v] of regs)
          if (key.startsWith(id + "[")) outer.regs.set(source + key.slice(id.length), v);
    ({ e, regs, arrays, mutable } = outer);
  }
  function visit(tree: Node) {
    for (const c of children(tree)) {
      tick(c);
      if (c.name === ":" || c.name === "PassStatement") continue;
      if (c.name === "AssignStatement") assign(c);
      else if (c.name === "ExpressionStatement") {
        const call = c.firstChild!;
        const macro = call.name === "CallExpression" && macros.get(text(call.firstChild!));
        if (macro) invoke(call, macro);
        else ref(call);
      } else if (c.name === "IfStatement") {
        const a = children(c);
        const test = children(a[1]);
        if (a.length === 3 && test.length === 3 && threadIds.has(text(test[0])) && text(test[1]) === "<") {
          const limit = num(test[2], e),
            all = threads;
          threads = Math.min(threads, limit);
          if (threads > 0) visit(a[2]);
          threads = all;
          continue;
        }
        for (let j = 0; j < a.length; ) {
          if (a[j].name === "else") {
            visit(a[j + 1]);
            break;
          }
          if (num(a[j + 1], e)) {
            visit(a[j + 2]);
            break;
          }
          j += 3;
        }
      } else if (c.name === "ForStatement") {
        const call = c.getChild("CallExpression");
        if (call && text(call.firstChild!) === "T.Parallel") {
          const { pos } = argumentsOf(file, call);
          if (parallel || !pos.length) fail(c, "Expected a single Parallel iteration space.");
          parallel = count(c, product(pos.map((x) => count(c, num(x, e)))));
          if (pos.length === 1) parallelIndex = text(c.getChild("VariableName")!);
          notes.add("Parallel expressions represent source operations");
          visit(body(c));
          parallel = 0;
          parallelIndex = "";
        } else if (call && text(call.firstChild!) === "T.vectorized") {
          const { pos } = argumentsOf(file, call),
            id = text(c.getChild("VariableName")!),
            old = e.get(id);
          if (pos.length !== 1) return fail(c, "Expected a single vectorized extent.");
          const extent = count(c, num(pos[0], e));
          if (extent > 256) fail(c, "Vectorized loop exceeds 256 iterations.");
          for (let j = 0; j < extent; j++) {
            e.set(id, j);
            path.push(id + "=" + j);
            visit(body(c));
            path.pop();
          }
          if (old === undefined) e.delete(id);
          else e.set(id, old);
        } else {
          const { start, end, step, id } = loop(c, e),
            old = e.get(id);
          if (Math.ceil((end - start) / step) > 4096) fail(c, "Vector loop exceeds 4,096 iterations.");
          for (let i = start; i < end; i += step) {
            e.set(id, i);
            path.push(id + "=" + i);
            visit(body(c));
            path.pop();
          }
          if (old === undefined) e.delete(id);
          else e.set(id, old);
        }
      } else fail(c, "Unsupported Vector statement " + c.name);
    }
  }
  visit(body(scope));
  if (code.some((t) => t.active === -1)) notes.add("Dynamic lane activity");
  const program: VectorProgram = { dialect, code };
  if (notes.size) program.note = [...notes].join(" · ");
  return { program, loads: [...loads], stores: [...stores], work, defined };
}
