import {
  assignment,
  body,
  children,
  items,
  params,
  walk,
  type Kernel,
  type Node,
  type SourceFile,
} from "./python.ts";

type Site = {
  line: number;
  owner: string;
  engine: string;
  label: string;
  reads: string[];
  writes: string[];
  context: string;
  source: string;
  event?: string;
  external?: boolean;
};
type Scope = Map<string, string>;
const unique = (a: string[]) => [...new Set(a)];
const allocation = /^T\.(alloc_(?:l1|l0a|l0b|l0c|shared|ub)|match_buffer|Tensor|StridedTensor|Buffer)$/;

export function hasEngineScopes(file: SourceFile, k: Kernel) {
  const seen = new Set<number>();
  let found = false;
  function check(tree: Node) {
    if (seen.has(tree.from)) return;
    seen.add(tree.from);
    const pending: Node[] = [];
    walk(tree, (c) => {
      if (found) return false;
      if (c.name !== "CallExpression") return;
      const op = file.text(c.firstChild!);
      if (op === "T.Cube" || op === "T.Vector") found = true;
      const macro = k.macros.get(op);
      if (macro) pending.push(body(macro));
    });
    return pending;
  }
  const queue = [body(k.entry)];
  while (queue.length && !found) queue.push(...(check(queue.pop()!) ?? []));
  return found;
}

// Explicit engine scopes are concurrent. Keep source sites and event expressions separate from timed actions.
export function sourceStructure(file: SourceFile, k: Kernel) {
  const { text, line } = file;
  const sites: Site[] = [],
    spaces = new Map<string, string>(),
    missing = new Set<string>();
  const scope: Scope = new Map();
  let truncated = false,
    budget = 120000;
  for (const p of params(k.entry)) {
    if (
      !p.length ||
      !p.some((q) => q.name === "TypeDef" && /\b(?:StridedTensor|Tensor|Buffer|handle)\b/.test(text(q)))
    )
      continue;
    const id = text(p[0]);
    scope.set(id, id);
    spaces.set(id, "GM");
  }
  function visit(tree: Node, env: Scope, owner: string, context: string[], depth: number) {
    function buffer(n: Node) {
      const base = n.getChild("Subscript") ? n.firstChild! : n;
      return env.get(text(base));
    }
    function refs(n: Node) {
      const out: string[] = [];
      walk(n, (c) => {
        if (c.name === "VariableName" && env.has(text(c))) out.push(env.get(text(c))!);
      });
      return unique(out);
    }
    function emit(
      n: Node,
      engine: string,
      label: string,
      reads: string[],
      writes: string[],
      extra: Partial<Site> = {},
    ) {
      if (sites.length >= 1500) {
        truncated = true;
        return;
      }
      sites.push({
        line: line(n),
        owner,
        engine,
        label,
        reads: unique(reads),
        writes: unique(writes),
        context: context.join(" / ").slice(-320),
        source: text(n).split("\n")[0].trim().slice(0, 160),
        ...extra,
      });
    }
    for (const n of children(tree)) {
      if (--budget < 0 || depth > 24 || sites.length >= 1500) {
        truncated = true;
        return;
      }
      if (n.name === ":" || n.name === "PassStatement") continue;
      if (n.name === "WithStatement") {
        const calls = n.getChildren("CallExpression"),
          ops = calls.map((c) => text(c.firstChild!));
        const engine = ops.includes("T.Cube") ? "Cube" : ops.includes("T.Vector") ? "Vector" : owner;
        if (ops.some((op) => op === "T.SimdVF" || op === "T.SimtVF")) {
          const r: string[] = [],
            w: string[] = [];
          walk(body(n), (c) => {
            if (c.name === "CallExpression") {
              const op = text(c.firstChild!);
              const a = items(c.getChild("ArgList")!).map((p) => p.at(-1)!);
              const store = /\.(vst\w*|vscatter|vsstb|pst)$/.test(op);
              if (store) {
                const target = a[/\.(vstore|vscatter)$/.test(op) ? 1 : 0];
                if (target) w.push(...refs(target));
              }
              if (/\.(vld\w*|vload|vgather\w*|pld)$/.test(op) && a.length) r.push(...refs(a[0]));
              if (k.macros.has(op)) missing.add(op + " (inside Vector scope)");
            }
            if (c.name === "MemberExpression" && c.getChild("Subscript") && buffer(c)) {
              const call = c.parent?.parent;
              if (
                call?.name === "CallExpression" &&
                /\.(vst\w*|vscatter|vsstb|pst)$/.test(text(call.firstChild!))
              )
                return;
              (c.nextSibling?.name === "AssignOp" ? w : r).push(buffer(c)!);
            }
          });
          emit(n, "VECTOR", ops.includes("T.SimtVF") ? "SIMT" : "SIMD", r, w);
        } else visit(body(n), env, engine, context, depth + 1);
        continue;
      }
      if (["ForStatement", "IfStatement", "WhileStatement"].includes(n.name)) {
        let start = n.from;
        for (const arm of n.getChildren("Body")) {
          const guard = file.raw.slice(start, arm.from).trim().replace(/\s+/g, " ").slice(0, 105);
          visit(arm, new Map(env), owner, [...context, guard], depth + 1);
          start = arm.to;
        }
        continue;
      }
      let call = n.firstChild;
      if (n.name === "AssignStatement") {
        const { left, right } = assignment(n);
        if (left.length !== 1 || right.length !== 1) continue;
        call = right[0];
        if (call.name === "ConditionalExpression") call = children(call)[0];
        const id = text(left[0]),
          op = call.name === "CallExpression" ? text(call.firstChild!) : "";
        if (allocation.test(op)) {
          const space = op.startsWith("T.alloc_") ? op.slice(8).toUpperCase().replace("SHARED", "UB") : "GM";
          const key = spaces.has(id) && env.get(id) !== id ? id + "@" + line(n) : id;
          env.set(id, key);
          spaces.set(key, space);
          continue;
        }
        if (op === "T.view" || op === "T.reshape") {
          const base = items(call.getChild("ArgList")!)[0]?.[0],
            alias = base && buffer(base);
          if (alias) env.set(id, alias);
          continue;
        }
        if (left[0].getChild("Subscript") && buffer(left[0]))
          emit(n, "Scalar", "Store", refs(right[0]), [buffer(left[0])!]);
        else if (call.name === "VariableName" && buffer(call)) env.set(id, buffer(call)!);
        else if (refs(right[0]).length && !k.macros.has(op)) emit(n, "Scalar", "Read", refs(right[0]), []);
      }
      if (!call || call.name !== "CallExpression") continue;
      const op = text(call.firstChild!),
        args = items(call.getChild("ArgList")!);
      const pos = args.filter((p) => p.length === 1).map((p) => p[0]);
      const at = (i: number) => (pos[i] ? refs(pos[i]) : []);
      const macro = k.macros.get(op);
      if (macro) {
        const inner = new Map(env);
        params(macro).forEach((p, i) => {
          const id = text(p[0]),
            arg = pos[i] ?? args.find((a) => a.length === 3 && text(a[0]) === id)?.[2];
          const alias = arg && buffer(arg);
          inner.delete(id);
          if (alias) inner.set(id, alias);
        });
        visit(body(macro), inner, owner, [...context, op + " · L" + line(call)], depth + 1);
      } else if (op === "T.copy" || op === "T.dual_copy") {
        const r = at(0),
          w = at(1),
          src = spaces.get(r[0]),
          dst = spaces.get(w[0]);
        const engine =
          src === "GM"
            ? "MTE2"
            : src === "L0C"
              ? "FIXP"
              : src === "L1"
                ? "MTE1"
                : dst === "GM" || src === "UB"
                  ? "MTE3"
                  : "Copy";
        emit(call, engine, op.slice(2), r, w);
      } else if (op === "T.gemm") emit(call, "CUBE", "GEMM", [...at(0), ...at(1)], at(2));
      else if (op === "T.fill" || op === "T.clear") emit(call, "VECTOR", op.slice(2), [], at(0));
      else if (/^T\.ascend_(cross_core_)?(set|wait)_flag$/.test(op)) {
        const cross = op.includes("cross_core"),
          event = pos
            .map((p) => text(p))
            .join(", ")
            .slice(0, 128);
        emit(call, "Signal", (cross ? "Cross-core " : "") + (op.includes("wait") ? "wait" : "set"), [], [], {
          event,
        });
      } else if (op === "T.ascend_pipe_barrier") {
        emit(call, "Signal", "Barrier wait", [], [], { event: pos.map(text).join(", ").slice(0, 128) });
      } else if (n.name === "ExpressionStatement" && !/^T\.(annotate_|set_hf32_mode|assume)/.test(op)) {
        missing.add(op);
        emit(call, "External", op, [], [], { external: true });
      }
    }
  }
  visit(body(k.entry), scope, "Shared", [], 0);
  return { sites, spaces, missing: [...missing], truncated };
}
export type Structure = ReturnType<typeof sourceStructure>;
