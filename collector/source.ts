import {
  assignment,
  body,
  children,
  items,
  markerNames,
  params,
  walk,
  type Kernel,
  type Node,
  type SourceFile,
} from "./python.ts";
import { argumentsOf, expressions, product, type Env, type Inputs, type Tensor } from "./expressions.ts";
import { analyzeTir, routes, type Tir, type Action } from "../viewer/tir.ts";
import { sha256 } from "./pipe.ts";
import { costs, type GridPath } from "../viewer/estimate.ts";
import { vectorTrace } from "./vector.ts";
import type { VectorProgram } from "../viewer/vector.ts";

import { chips } from "./source-settings.ts";
export { chips };
export interface Launch {
  chip: (typeof chips)[number];
  block: number;
  inputs: Inputs;
  shared?: Inputs;
}
import { localAccess, partitionCopies, type CopyFootprint } from "./regions.ts";
import { stageOrder, type Stage } from "./stages.ts";
type Step = Action & { gm?: number[][]; layout?: number[]; footprint?: CopyFootprint; position?: Stage };
const widths = new Map(
  Object.entries({
    float16: 2,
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
const alloc = new Map(
  Object.entries({
    alloc_shared: "UB",
    alloc_ub: "UB",
    alloc_l1: "L1",
    alloc_l0a: "L0A",
    alloc_l0b: "L0B",
    alloc_l0c: "L0C",
    Tensor: "GM",
    StridedTensor: "GM",
    make_tensor_from_addr: "GM",
    view: "GM",
  }),
);
const unique = <T>(a: T[]) => [...new Set(a)];
const digest = (s: string) => sha256(new TextEncoder().encode(s));
// Cache only within a source file. Each block still derives its own coordinates and input signature.
const signatures = new WeakMap<
  SourceFile,
  { raw: string; source: Promise<string>; regions: Map<string, Promise<string>> }
>();
function fingerprints(file: SourceFile) {
  let entry = signatures.get(file);
  if (!entry || entry.raw !== file.raw) {
    entry = { raw: file.raw, source: digest(file.raw), regions: new Map() };
    signatures.set(file, entry);
  }
  return entry;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export async function analyzePython(
  file: SourceFile,
  k: Kernel,
  filename: string,
  launch: Launch,
  detail = true,
): Promise<Tir> {
  const { text, line, fail, raw } = file,
    { inputs, block, chip } = launch;
  const expr = expressions(file, inputs);
  const { value, num, tensor, region, loop, tick } = expr;
  const programs: VectorProgram[] = [];
  const programIndex = new Map<string, number>();
  let retained = 0;
  const parameters = JSON.stringify(launch.shared ?? inputs);
  if (parameters.length > 16384) throw Error("Limit inputs to 16 KiB.");
  for (const f of k.fields) {
    const v = inputs[f.name];
    if (
      !Object.hasOwn(inputs, f.name) ||
      (f.kind === "array"
        ? !Array.isArray(v) || !v.every(Number.isSafeInteger)
        : f.kind === "text"
          ? typeof v !== "string" || !v.length
          : !Number.isSafeInteger(v))
    )
      throw Error("Check " + f.name + ".");
  }
  const tensors = new Map<number, Tensor>(),
    used = new Set<string>();
  const versions = new Map<string, Tensor[]>();
  const pipelines = new Set<number>();
  let hf32: "nearest_even" | "nearest_zero" | undefined;
  const names = new Map<string, Tensor>();
  const reshaped = new Set<string>(),
    strided = new Set<string>(),
    partitioned = new Set<string>();
  let blocks = 0,
    sids = 1;
  const args = (n: Node) => argumentsOf(file, n);
  const signature: unknown[] = [];
  function declare(id: string, n: Node, e: Env, formal = false): Tensor {
    const { op, pos, kw } = args(n);
    const method = op.slice(2),
      space = alloc.get(method);
    if (!space || !op.startsWith("T.")) return fail(n, "Unknown allocation " + op);
    const at = (i: number, key: string) => pos[i] ?? kw.get(key) ?? fail(n, "Missing " + key + " for " + id);
    const base = method === "view" ? tensor(at(0, "buffer"), e) : undefined;
    const address = method === "make_tensor_from_addr";
    const dimensions = value(at(base || address ? 1 : 0, "shape"), e);
    const shape = typeof dimensions === "number" && space !== "GM" ? [dimensions] : dimensions;
    const dtype = base?.dtype ?? value(at(method === "StridedTensor" || address ? 2 : 1, "dtype"), e);
    if (
      !Array.isArray(shape) ||
      !shape.length ||
      shape.length > 16 ||
      !shape.every((a) => Number.isSafeInteger(a) && a > 0)
    )
      return fail(n, "Invalid shape for " + id);
    if (typeof dtype !== "string" || !widths.has(dtype)) return fail(n, "Unsupported dtype for " + id);
    const bytes = product(shape) * widths.get(dtype)!;
    if (!Number.isSafeInteger(bytes) || (base && (base.space !== "GM" || base.bytes !== bytes)))
      fail(n, "Invalid view or size for " + id);
    let strides;
    if (method === "StridedTensor" || (address && kw.has("strides"))) {
      strides = value(at(address ? 3 : 1, "strides"), e);
      if (
        !Array.isArray(strides) ||
        strides.length !== shape.length ||
        strides.some((s, i, a) => s < (i === shape.length - 1 ? 1 : a[i + 1] * shape[i + 1]))
      )
        fail(n, "Invalid or overlapping strides.");
    }
    if (formal && launch.shared)
      signature.push([
        id,
        shape,
        dtype,
        strides ?? shape.map((_, i) => product(shape.slice(i + 1))),
        inputs[id],
      ]);
    const old = tensors.get(n.from);
    if (old) {
      if (old.name !== id || !same(old.shape, shape) || old.dtype !== dtype)
        fail(n, "Allocation varies across iterations or lanes.");
      return old;
    }
    if (tensors.size >= 256) fail(n, "Limit the kernel to 256 tensors.");
    const t = { id: "b" + tensors.size, name: id, space, dtype, bytes, shape };
    tensors.set(n.from, t);
    names.set(t.id, t);
    if (strides || address) strided.add(t.id);
    if (space !== "GM") used.add(t.id);
    return t;
  }
  function assign(n: Node, e: Env) {
    const { left, right } = assignment(n);
    if (left.length !== right.length || left.some((a) => a.name !== "VariableName"))
      fail(n, "Expected a simple assignment.");
    const values = right.map((r, i) => {
      const id = text(left[i]);
      if (r.name === "CallExpression") {
        const op = text(r.firstChild!);
        if (op === "T.reshape") {
          const { pos, kw } = args(r);
          if (pos.length !== 2 || kw.size || pos[0].getChild("Subscript"))
            return fail(r, "Expected reshape of a complete dense tensor.");
          const base = tensor(pos[0], e),
            shape = value(pos[1], e);
          if (
            strided.has(base.id) ||
            partitioned.has(base.id) ||
            [...versions.values()].some((list) => list.some((v) => v.id === base.id)) ||
            !Array.isArray(shape) ||
            !shape.length ||
            shape.length > 16 ||
            !shape.every((v) => Number.isSafeInteger(v) && v > 0) ||
            product(shape) !== product(base.shape)
          )
            return fail(r, "Reshape requires dense storage and the same number of elements.");
          reshaped.add(base.id);
          return { ...base, shape };
        }
        if (op === "T.dynamic") return inputs[id] ?? fail(n, "Supply " + id + ".");
        if (op.startsWith("T.") && alloc.has(op.slice(2))) return declare(id, r, e);
      }
      return value(r, e);
    });
    left.forEach((a, i) => e.set(text(a), values[i]));
  }
  const outer: Env = new Map(Object.entries(inputs));
  for (const a of k.constants) assign(a, outer);
  for (const p of params(k.entry)) {
    const id = text(p[0]),
      call = p.find((c) => c.name === "TypeDef")?.getChild("CallExpression");
    if (call && /^T\.(?:StridedTensor|Tensor)$/.test(text(call.firstChild!))) {
      const t = declare(id, call, outer, true);
      outer.set(id, t);
      if (Array.isArray(inputs[id]) && inputs[id].length !== product(t.shape))
        fail(call, "Supply " + product(t.shape) + " entries for " + id + ".");
    }
  }
  const slices = new Map<string, Tensor>();
  function slice(t: Tensor, key: string, local: boolean) {
    const name = t.name + "[" + key + "]";
    if (!slices.has(name)) {
      if (tensors.size >= 256) fail(k.entry, "Too many indexed buffers.");
      const part = {
        ...t,
        id: "b" + tensors.size,
        name,
        shape: t.shape.slice(1),
        bytes: t.bytes / t.shape[0],
      };
      tensors.set(-tensors.size, part);
      names.set(part.id, part);
      slices.set(name, part);
      if (local) used.add(part.id);
    }
    return slices.get(name)!;
  }
  function expand(sid: number) {
    const steps: Step[] = [],
      initialized = new Set<string>(),
      path: string[] = [];
    let entered = false;
    const addresses = new Map<string, string>();
    const flags = new Map<string, number>(),
      pending = new Map<string, number[]>(),
      lastOn = new Map<string, number>();
    function access(n: Node, e: Env) {
      const r = region(n, e),
        t = r.t;
      const key = addresses.get(t.id);
      if (key !== undefined && r.extent[0] === 1) r.t = slice(t, key + "," + r.start[0], false);
      else if (
        t.space === "UB" &&
        !reshaped.has(t.id) &&
        t.shape.length >= 3 &&
        n.getChild("Subscript") &&
        items(n.getChild("Subscript")!)[0][0].name !== "Slice"
      ) {
        if (!partitioned.has(t.id)) {
          if (steps.some((s) => s.writes.includes(t.id) || s.reads.includes(t.id)) || t.shape[0] > 32)
            fail(n, "Expected a fixed leading slot dimension.");
          used.delete(t.id);
          partitioned.add(t.id);
          for (let j = 0; j < t.shape[0]; j++) slice(t, String(j), true);
        }
        r.t = slice(t, String(r.start[0]), true);
      } else if (partitioned.has(t.id)) fail(n, "Mixed whole-buffer and indexed copies.");
      return r;
    }
    let pipeline: Stage | undefined,
      scopeId = 0;
    const rotating = new Map<string, Tensor[]>();
    function annotate(dict: Node, e: Env) {
      if (dict.name !== "DictionaryExpression" || path.length)
        fail(dict, "Expected a version map before the loop.");
      const entries = children(dict)
        .slice(1, -1)
        .filter((n) => n.name !== ",");
      if (entries.length % 3) fail(dict, "Invalid version map.");
      for (let i = 0; i < entries.length; i += 3) {
        const t = tensor(entries[i], e),
          entry = entries[i + 2];
        let count: number;
        if (entry.name === "TupleExpression") {
          const pair = items(entry);
          if (pair.length !== 2 || value(pair[1][0], e) !== "iteration")
            fail(entry, "Only an explicit iteration version mode is supported.");
          count = num(pair[0][0], e);
        } else count = num(entry, e);
        if (t.space === "GM" || count < 1 || count > 16 || entries[i + 1].name !== ":")
          fail(dict, "Expected 1–16 local slots.");
        if (count === 1) continue;
        if (initialized.has(t.id) || rotating.has(t.name) || reshaped.has(t.id))
          fail(dict, "Version annotations must precede all uses.");
        if (!versions.has(t.id)) {
          const slots = [t];
          for (let j = 1; j < count; j++) {
            if (tensors.size >= 256) fail(dict, "Too many declared slots.");
            const slot = { ...t, id: "b" + tensors.size, name: t.name + "[" + j + "]" };
            tensors.set(-tensors.size, slot);
            names.set(slot.id, slot);
            used.add(slot.id);
            slots.push(slot);
          }
          versions.set(t.id, slots);
        }
        const slots = versions.get(t.id)!;
        if (slots.length !== count) fail(dict, "Inconsistent version count.");
        rotating.set(t.name, slots);
      }
    }
    function push(n: Node, part: Omit<Step, "node" | "line" | "path">) {
      if (!entered) fail(n, "Expected T.Kernel or T.MixedKernel.");
      if (steps.length >= 512) fail(n, "Limit the selected path to 512 operations. Try a smaller shape.");
      for (const id of [...part.reads, ...part.writes]) used.add(id);
      for (const id of part.writes) initialized.add(id);
      const pipe = part.pipe === "VECTOR" ? "V" : part.pipe;
      const edges = pending.get(pipe);
      if (edges?.length) {
        part.flags = unique(edges);
        pending.delete(pipe);
      }
      lastOn.set(pipe, steps.length);
      steps.push({
        position: pipeline,
        node: n.from,
        line: line(n),
        path: path.join(" / ") || "Block " + block,
        ...part,
      });
    }
    function vector(n: Node, e: Env, simt: boolean) {
      const ops: string[] = [],
        loads: string[] = [],
        stores: string[] = [];
      const src = text(n),
        isVmi = /\bT\.vmi\./.test(src),
        parallel = /\bT\.Parallel\s*\(/.test(src);
      const extended =
        isVmi ||
        (!simt && parallel) ||
        /\bT\.simd\.(vld2|vst2|vgather[2b]|vscatter|pst|pld|vsstb|make_ubuf_ptr)\b/.test(src) ||
        (simt &&
          /\bT\.(get_thread_binding|vectorized|Ramp|alloc_local|alloc_var|cast|Cast|Broadcast|extract_lane|Select|exp|sqrt|max|min|if_then_else)\b/.test(
            src,
          ));
      const trace = () =>
        vectorTrace(
          file,
          n,
          e,
          expr,
          (t, slot, at) => {
            if (!partitioned.has(t.id)) return t;
            if (slot === undefined || slot < 0 || slot >= t.shape[0])
              return fail(at, "Expected a valid slot index.");
            return slice(t, String(slot), true);
          },
          isVmi ? "VMI" : simt || parallel ? "Parallel" : "SIMD",
        );
      let program: VectorProgram | undefined, programNote: string | undefined;
      let units = 0;
      function scanVector(tree: Node, factor: number) {
        walk(tree, (c) => {
          tick(c);
          if (c.name === "IfStatement") {
            const parts = children(c);
            if (parts.length !== 3) fail(c, "Only a single vector predicate is supported.");
            if (num(parts[1], e)) scanVector(parts[2], factor);
            return false;
          }
          if (c.name === "ForStatement") {
            if (simt && text(c.getChild("CallExpression")?.firstChild ?? c) === "T.Parallel") {
              const { pos } = args(c.getChild("CallExpression")!);
              if (!pos.length || pos.some((x) => num(x, e) <= 0))
                fail(c, "Expected a positive parallel extent.");
              scanVector(body(c), factor * product(pos.map((x) => num(x, e))));
              return false;
            }
            const { start, end, id } = loop(c, e);
            if (end <= start) return false;
            if (/\bif\b/.test(text(c)) && new RegExp("\\bif[^:\\n]*\\b" + id + "\\b").test(text(c))) {
              if (end - start > 128) fail(c, "Vector predicate expansion exceeds 128 iterations.");
              const prev = e.get(id);
              for (let j = start; j < end; j++) {
                e.set(id, j);
                scanVector(body(c), factor);
              }
              if (prev === undefined) e.delete(id);
              else e.set(id, prev);
            } else scanVector(body(c), factor * (end - start));
            return false;
          }
          if (simt) {
            if (c.name.endsWith("Statement") && !["ForStatement", "AssignStatement"].includes(c.name))
              fail(c, "Only direct SIMT assignments are supported.");
            if (
              c.name === "CallExpression" &&
              !["T.Parallel", "range", "T.Serial", "T.Unroll"].includes(text(c.firstChild!))
            )
              fail(c, "Unsupported SIMT call.");
            if (c.name === "MemberExpression" && c.getChild("Subscript")) {
              const t = tensor(c.firstChild!, e);
              (c.nextSibling?.name === "AssignOp" ? stores : loads).push(t.id);
            }
            if (c.name === "BinaryExpression") {
              ops.push(text(children(c)[1]));
              units += factor;
            }
            if (c.name === "MemberExpression" && c.getChild("Subscript")) units += factor;
            return;
          }
          if (["IfStatement", "WhileStatement", "WithStatement", "ConditionalExpression"].includes(c.name))
            fail(c, "Unsupported branch inside SIMD scope.");
          if (c.name !== "CallExpression") return;
          const { op, pos } = args(c);
          if (!op.startsWith("T.simd.")) {
            if (
              !/^T\.(Serial|serial|Unroll|unroll|Cast|cast|reinterpret|bfloat16|float16|float32|u?int(?:8|16|32|64))$/.test(
                op,
              ) &&
              op !== "range"
            )
              fail(c, "Unsupported call inside SIMD scope: " + op);
            return;
          }
          const name = op.slice(7);
          ops.push(name);
          if (name !== "alloc_local") units += 64 * factor * (name === "vexp" ? 4 : name === "vmula" ? 2 : 1);
          if (/^v(ld|st)/.test(name)) {
            if (!["vld", "vsts", "vst"].includes(name) || !pos.length)
              fail(c, "Unsupported SIMD memory operation " + op);
            const a = pos[0],
              t = tensor(a.getChild("Subscript") ? a.firstChild! : a, e);
            let selected = t;
            if (partitioned.has(t.id)) {
              const axis = a.getChild("Subscript") ?? fail(a, "Expected a slot index.");
              const slot = num(items(axis)[0][0], e);
              if (slot < 0 || slot >= t.shape[0]) fail(a, "Slot out of bounds.");
              selected = slice(t, String(slot), true);
            }
            (name === "vld" ? loads : stores).push(selected.id);
          }
        });
      }
      if (extended) {
        const info = trace();
        program = info.program;
        loads.push(...info.loads);
        stores.push(...info.stores);
        for (const id of info.stores) {
          const bytes = names.get(id)!.bytes;
          if (initialized.has(id) && !info.defined.get(id)?.some(([l, r]) => l === 0 && r === bytes))
            loads.push(id);
        }
        ops.push(...program.code.map((t) => t.op));
        units = info.work;
      } else {
        scanVector(body(n), 1);
        if (detail && retained < 16384) {
          try {
            program = trace().program;
          } catch (err) {
            programNote = (err as Error).message.slice(0, 240);
          }
        }
      }
      let programId: number | undefined;
      if (detail && program?.code.length) {
        const key = JSON.stringify(program);
        programId = programIndex.get(key);
        if (programId === undefined && retained + program.code.length <= 16384) {
          programId = programs.length;
          programs.push(program);
          programIndex.set(key, programId);
          retained += program.code.length;
        }
      }
      const writes = unique(stores),
        last = steps.at(-1);
      if (
        !loads.length &&
        writes.length === 1 &&
        last?.kind === "copy" &&
        same(last.writes, writes) &&
        last.bytes! < names.get(writes[0])!.bytes
      )
        loads.push(writes[0]);
      if (!writes.length && loads.length) fail(n, "Read-only SIMD scope.");
      push(n, {
        kind: "simd",
        role: "Vector",
        pipe: "VECTOR",
        title:
          (isVmi ? "VMI " : simt ? "SIMT " : "SIMD ") + writes.map((id) => names.get(id)!.name).join(", "),
        ...(programId !== undefined
          ? { programs: [programId] }
          : detail && writes.length
            ? { programNote: programNote || "Vector detail limit reached" }
            : {}),
        reads: unique(loads),
        writes,
        ops: simt ? ["Parallel", ...unique(ops)] : unique(ops),
        vectorWork: [units],
      });
    }
    function effect(n: Node, e: Env, depth: number) {
      if (n.name !== "CallExpression") return fail(n, "Expected a TileLang call.");
      const { op, pos, kw } = args(n);
      const arg = (i: number) => pos[i] ?? fail(n, "Missing argument for " + op);
      const macro = k.macros.get(op);
      if (macro) {
        const formal = params(macro);
        if (depth >= 16 || pos.length + kw.size !== formal.length)
          fail(n, "Check macro arguments or recursion for " + op);
        const inner = new Map(outer);
        for (const [i, p] of formal.entries()) {
          const id = text(p[0]);
          inner.set(id, value(pos[i] ?? kw.get(id) ?? fail(n, "Missing " + id), e));
        }
        visit(body(macro), inner, depth + 1);
      } else if (op === "T.ascend_set_flag" || op === "T.ascend_wait_flag") {
        const channel = String(value(arg(0), e)),
          key = channel + ":" + num(arg(1), e);
        if (!/^(V|MTE[123]|FIXP|CUBE)_(V|MTE[123]|FIXP|CUBE)$/.test(channel) || k.mixed)
          fail(n, "Unsupported flag channel.");
        const [from, to] = channel.split("_");
        if (op === "T.ascend_set_flag") {
          if (flags.has(key)) fail(n, "Duplicate flag " + key);
          flags.set(key, lastOn.get(from) ?? -1);
        } else {
          const j = flags.get(key) ?? fail(n, "Missing producer for " + key);
          flags.delete(key);
          if (j >= 0) pending.set(to, [...(pending.get(to) ?? []), j]);
        }
      } else if (op === "T.set_hf32_mode") {
        const mode = value(arg(0), e);
        if (mode !== "nearest_even" && mode !== "nearest_zero") return fail(n, "Unsupported HF32 mode.");
        if (hf32 && hf32 !== mode) fail(n, "Varying HF32 modes are unsupported.");
        hf32 = mode;
      } else if (op === "T.annotate_buffer_versions") {
        annotate(arg(0), e);
      } else if (op === "T.assume") {
        if (!num(arg(0), e)) fail(n, "Shape or control data violates " + text(arg(0)));
      } else if (op === "T.fill") {
        const t = tensor(arg(0), e);
        if (t.space !== "UB" || kw.size || pos.length !== 2 || partitioned.has(t.id))
          fail(n, "Expected a complete UB fill.");
        if (typeof value(arg(1), e) !== "number") fail(n, "Expected a constant fill value.");
        const lanes = product(t.shape);
        push(n, {
          kind: "simd",
          role: "Vector",
          pipe: "VECTOR",
          title: "Fill " + t.name,
          reads: [],
          writes: [t.id],
          ops: ["fill"],
          vectorWork: [lanes],
        });
      } else if (op === "T.copy" || op === "T.dual_copy") {
        const a = access(arg(0), e),
          b = access(arg(1), e),
          src = a.t,
          dst = b.t;
        const pair = src.space + "/" + dst.space,
          route = routes[pair],
          dual = op === "T.dual_copy";
        if (!route) fail(n, "Unsupported transfer " + pair);
        const countA = product(a.extent),
          countB = product(b.extent);
        if (!dual && countA !== countB)
          fail(n, "Copy extents differ. Specify the full source and destination slices.");
        if (dual && (src.space === "UB" ? countA * sids !== countB : countA !== countB * sids))
          fail(n, "Dual copy extents do not match the Vector lane count.");
        const [role, pipe] = route.split("/");
        const bridge = pair === "UB/L1" ? "Vector → Cube" : pair === "L0C/UB" ? "Cube → Vector" : undefined;
        if (bridge && !dual) fail(n, "Expected a dual copy for " + pair);
        const reads = [src.id];
        if (b.bytes < dst.bytes && dst.space !== "GM" && initialized.has(dst.id)) reads.push(dst.id);
        const g = src.space === "GM" ? a : dst.space === "GM" ? b : undefined;
        push(n, {
          kind: "copy",
          footprint: [localAccess(a), localAccess(b)],
          role: role as Action["role"],
          pipe,
          title:
            src.space === "GM"
              ? "Load " + src.name
              : dst.space === "GM"
                ? "Store " + dst.name
                : src.name + " → " + dst.name,
          reads,
          writes: [dst.id],
          bytes: src.space === "GM" || (dual && pair === "L0C/UB") ? a.bytes : b.bytes,
          dual,
          ...(bridge ? { bridge } : {}),
          ...(g ? { gm: [g.start, g.extent], layout: g.t.shape } : {}),
        });
      } else if (op === "T.gemm") {
        const [a, b, c] = [0, 1, 2].map((i) => region(arg(i), e));
        const flag = (id: string, i: number) => {
          const x = kw.get(id) ?? pos[i];
          return x ? !!num(x, e) : false;
        };
        const dims = (d: number[], transpose: boolean) => (transpose ? [...d].reverse() : d);
        const [m, r] = dims(a.extent, flag("transpose_A", 3)),
          [r2, cols] = dims(b.extent, flag("transpose_B", 4));
        if ([a, b, c].some((v) => v.extent.length !== 2) || r !== r2 || !same([m, cols], c.extent))
          fail(n, "GEMM shapes do not match. Check transposes and tile sizes.");
        const clear = flag("clear_accum", 6);
        push(n, {
          kind: "gemm",
          role: "Cube",
          pipe: "CUBE",
          title: (clear ? "GEMM " : "Accumulate ") + c.t.name,
          reads: [a.t.id, b.t.id, ...(clear ? [] : [c.t.id])],
          writes: [c.t.id],
          dims: [m, cols, r],
        });
      } else fail(n, "Unsupported operation " + op);
    }

    function visit(scope: Node, e: Env, depth: number) {
      for (const n of children(scope)) {
        tick(n);
        switch (n.name) {
          case ":":
          case "PassStatement":
            break;
          case "AssignStatement":
            assign(n, e);
            {
              const { left, right } = assignment(n);
              if (
                right.length === 1 &&
                right[0].name === "CallExpression" &&
                text(right[0].firstChild!) === "T.make_tensor_from_addr"
              ) {
                const ptr = args(right[0]).pos[0],
                  sub = ptr?.getChild("Subscript");
                if (!sub || items(sub).length !== 1) return fail(n, "Expected a pointer table and index.");
                const table = tensor(ptr.firstChild!, e),
                  idx = num(items(sub)[0][0], e);
                if (table.shape.length !== 1 || idx < 0 || idx >= table.shape[0])
                  fail(n, "Invalid pointer table index.");
                addresses.set(tensor(left[0], e).id, String(idx));
              }
            }
            break;
          case "ExpressionStatement":
            if (n.firstChild!.name !== "String") effect(n.firstChild!, e, depth);
            break;
          case "IfStatement": {
            const a = children(n);
            for (let i = 0; i < a.length; i += 3) {
              if (a[i].name === "else") {
                visit(a[i + 1], e, depth);
                break;
              }
              if (num(a[i + 1], e)) {
                visit(a[i + 2], e, depth);
                break;
              }
            }
            break;
          }
          case "ForStatement": {
            const { start, end, id, pipelined, offset } = loop(n, e);
            if (pipelined && pipeline) fail(n, "Nested pipelines are unsupported.");
            if (pipelined) pipelines.add(n.from);
            const loopId = ++scopeId;
            if (end - start > 4096 || n.getChildren("Body").length !== 1)
              fail(n, "Expected at most 4,096 iterations and no for/else.");
            for (let i = start; i < end; i++) {
              if (pipelined) {
                pipeline = { scope: loopId, iteration: i - start, stage: 0, offset, explicit: false };
                for (const [key, slots] of rotating) e.set(key, slots[(i - start) % slots.length]);
              }
              e.set(id, i);
              path.push(id + "=" + i);
              visit(body(n), e, depth);
              path.pop();
            }
            if (pipelined) pipeline = undefined;
            break;
          }
          case "WithStatement": {
            const call = n.getChild("CallExpression") ?? fail(n, "Expected a TileLang scope.");
            const { op, pos, kw } = args(call);
            const contexts = n.getChildren("CallExpression");
            if (op === "T.Stage") {
              if (!pipeline || pipeline.explicit || pos.length !== 1 || kw.size)
                return fail(call, "Use a single stage inside T.Pipelined.");
              const stage = num(pos[0], e);
              if (stage < 0 || stage > 4096 || (stage > 0 && !pipeline.offset))
                fail(call, "Use a nonnegative stage and enable_offset=True for offsets.");
              const prev: Stage = pipeline;
              pipeline = { ...prev, stage, explicit: true };
              if (contexts.length === 1) visit(body(n), e, depth);
              else {
                const vf = args(contexts[1]).op;
                if (contexts.length !== 2 || !["T.SimdVF", "T.SimtVF"].includes(vf))
                  fail(n, "Expected Stage and a Vector scope.");
                vector(n, e, vf === "T.SimtVF");
              }
              pipeline = prev;
              break;
            }
            if (contexts.length !== 1) fail(n, "Unsupported combined scopes.");
            if (op === "T.SimdVF" || op === "T.SimtVF") {
              vector(n, e, op === "T.SimtVF");
              break;
            }
            if (!["T.Kernel", "T.MixedKernel"].includes(op) || entered || !pos.length || pos.length !== 1)
              fail(n, "Expected a single kernel scope with a one-dimensional grid.");
            entered = true;
            blocks = num(pos[0], e);
            if (!Number.isSafeInteger(block) || block < 0 || block >= blocks)
              fail(n, "Block must be between 0 and " + (blocks - 1) + ".");
            sids = op === "T.Kernel" ? 1 : kw.has("sids") ? num(kw.get("sids")!, e) : 2;
            if (sids !== 1 && sids !== 2) fail(n, "Expected one or two Vector lanes.");
            const names = markerNames(raw.slice(n.from, body(n).from));
            if (names) {
              if (names.length !== (op === "T.Kernel" ? 1 : 2))
                fail(n, "Check the block and subcore bindings.");
              e.set(names[0], block);
              if (names[1]) e.set(names[1], sid);
            }
            visit(body(n), e, depth);
            break;
          }
          default:
            fail(n, "Unsupported statement " + n.name);
        }
      }
    }
    visit(body(k.entry), new Map(outer), 0);
    return steps;
  }
  const sig = fingerprints(file),
    hashes: Promise<void>[] = [];
  const lanes = [expand(0)];
  if (sids === 2) lanes.push(expand(1));
  if (lanes.some((l) => l.length !== lanes[0].length)) throw Error("Divergent Vector paths are unsupported.");
  const steps: Action[] = [],
    footprints: (CopyFootprint | undefined)[] = [],
    positions: (Stage | undefined)[] = [];
  for (const [i, first] of lanes[0].entries()) {
    const group = lanes.map((l) => l[i]);
    const { gm, layout, footprint, position, ...s } = first;
    function requireSame(ok: boolean) {
      if (!ok) throw Error("Python L" + s.line + " · Divergent Vector paths are unsupported.");
    }
    requireSame(group.every((t) => t.node === s.node && t.path === s.path && t.kind === s.kind));
    requireSame(group.every((t) => same(t.position, position)));
    if (s.kind === "simd") {
      const active = group.filter((t) => t.writes.length);
      if (!active.length) continue;
      requireSame(active.every((t) => same(t.writes, active[0].writes)));
      s.vectors = group.flatMap((t, j) => (t.writes.length ? [j] : []));
      s.vectorWork = group.map((t) => (t.writes.length ? t.vectorWork![0] : 0));
      s.ops = unique(active.flatMap((t) => t.ops!));
      if (active.every((t) => t.programs)) s.programs = active.flatMap((t) => t.programs!);
      else {
        delete s.programs;
        const why = active.find((t) => t.programNote)?.programNote;
        if (why) s.programNote = why;
      }
      s.writes = active[0].writes;
      s.title = active[0].title;
      s.reads = unique(active.flatMap((t) => t.reads));
    } else if (s.kind === "copy") {
      requireSame(group.every((t) => same(t.writes, s.writes) && t.reads[0] === s.reads[0]));
      if (footprint)
        for (const j of [0, 1]) {
          const a = footprint[j];
          if (a && group.some((t) => !same(t.footprint?.[j], a))) a.runs = null;
        }
      const shared = s.dual || s.role === "Cube";
      if (shared) requireSame(group.every((t) => t.bytes === s.bytes && same(t.gm, gm)));
      else s.bytes = group.reduce((n, t) => n + t.bytes!, 0);
      s.reads = unique(group.flatMap((t) => t.reads));
      if (gm) {
        const regions = shared ? [gm] : group.map((t) => t.gm!);
        if (regions.length === 2 && s.pipe === "MTE2") {
          const [[a, na], [b, nb]] = regions;
          const count = product(
            a.map((x, j) => Math.max(0, Math.min(x + na[j], b[j] + nb[j]) - Math.max(x, b[j]))),
          );
          s.overlap = count * (s.bytes! / (product(na) + product(nb)));
        }
        requireSame(group.every((t) => same(layout, t.layout)));
        const key = JSON.stringify(
          reshaped.has(s.reads[0]) || reshaped.has(s.writes[0]) ? [layout, regions] : regions,
        ).replaceAll(",", ", ");
        const hash = sig.regions.get(key) ?? digest(key);
        if (sig.regions.size < 2048) sig.regions.set(key, hash);
        hashes.push(
          hash.then((value) => {
            s.region = value;
          }),
        );
      }
    } else
      requireSame(
        group.every((t) => same(t.dims, s.dims) && same(t.reads, s.reads) && same(t.writes, s.writes)),
      );
    if (s.flags && steps.length !== i) throw Error("Cannot align flags across empty Vector scopes.");
    steps.push(s);
    footprints.push(footprint);
    positions.push(position);
  }
  if (!steps.length)
    throw new IdleBlock("No active operations in this block. Select a different block or shape.");
  await Promise.all(hashes);
  const regions = partitionCopies(
    [...tensors.values()].filter((t) => used.has(t.id)).map(({ shape, ...b }) => b),
    steps,
    footprints,
    tensors.size,
  );
  stageOrder(steps, positions);
  const f: Tir = {
    format: "kernel-pipeline/source-0.1",
    name: k.name,
    kernel: k.name,
    origin: "TileLang source · " + chip,
    file: filename,
    sha256: await sig.source,
    inputs: await digest(parameters),
    source: {
      chip,
      mode: k.mixed ? "MixedKernel" : "Kernel",
      pipelines: pipelines.size,
      ...(programs.length ? { programs } : {}),
      split: regions.split,
      fallback: regions.fallback,
      ...(hf32 ? { hf32 } : {}),
      versioned: versions.size,
      parameters,
      ...(signature.length ? { signature: await digest(JSON.stringify(signature)) } : {}),
    },
    block,
    blocks,
    sids,
    buffers: regions.buffers,
    steps,
    sites: [],
  };
  analyzeTir(f);
  return f;
}

class IdleBlock extends Error {}
export async function analyzeGrid(
  file: SourceFile,
  k: Kernel,
  filename: string,
  launch: Launch,
  alive = () => true,
) {
  const f = await analyzePython(file, k, filename, launch);
  const groups = new Map<string, GridPath>();
  const ids = Array.from({ length: Math.min(128, f.blocks) }, (_, i) => i).filter((b) => b !== f.block);
  let size = 0;
  try {
    costs(analyzeTir(f));
  } catch {
    return f;
  }
  const begin = performance.now();
  for (const block of ids) {
    if (!alive() || performance.now() - begin > 20000) {
      f.source!.gridStop = "Stopped before block " + block + " (time limit or cancellation)";
      break;
    }
    let tasks: number[][];
    let peakUB = 0;
    try {
      const alt = await analyzePython(file, k, filename, { ...launch, block }, false);
      const model = analyzeTir(alt);
      tasks = costs(model);
      peakUB = model.peaks.find((p) => p.space === "UB")?.peak ?? 0;
    } catch (e) {
      if (e instanceof IdleBlock) tasks = [];
      else {
        f.source!.gridStop = ("Block " + block + " · " + (e as Error).message).slice(0, 350);
        break;
      }
    }
    const key = JSON.stringify([tasks, peakUB]);
    if (!groups.has(key)) {
      size += tasks.length;
      if (size > 4096) {
        f.source!.gridStop = "4,096 operation limit at block " + block;
        break;
      }
      groups.set(key, { blocks: [], tasks, peakUB });
    }
    groups.get(key)!.blocks.push(block);
    if (block % 8 === 7) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  f.source!.grid = [...groups.values()];
  if (!f.source!.gridStop && ids.length + 1 < f.blocks)
    f.source!.gridStop = "Block sampling limit (first 128 plus selected block)";
  return f;
}
