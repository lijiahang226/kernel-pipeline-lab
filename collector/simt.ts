import { assignment, body, children, walk, SourceIssue, type Node, type SourceFile } from "./python.ts";
import { argumentsOf, product, widths, type Env, type Tensor, type expressions } from "./expressions.ts";

function storage(env: Env, n: Node, file: SourceFile): Tensor | undefined {
  const t = env.get(file.text(n.firstChild!));
  if (t && typeof t === "object" && !Array.isArray(t)) return t;
}

export function summarizeParallel(
  file: SourceFile,
  scope: Node,
  env: Env,
  expr: ReturnType<typeof expressions>,
) {
  const { text, fail } = file;
  const loops = body(scope).getChildren("ForStatement");
  if (loops.length !== 1 || children(body(scope)).some((n) => n.name !== ":" && n.name !== "ForStatement"))
    return;
  const loop = loops[0],
    call = loop.getChild("CallExpression");
  if (!call || text(call.firstChild!) !== "T.Parallel") return;
  let needsSummary = false;
  walk(body(loop), (n) => {
    if (
      n.name === "IfStatement" ||
      (n.name === "MemberExpression" && n.getChild("Subscript") && storage(env, n, file)?.space === "GM")
    )
      needsSummary = true;
  });
  if (!needsSummary) return;
  const { pos, kw } = argumentsOf(file, call);
  const ids = loop
    .getChildren("VariableName")
    .filter((n) => n.from < call.from)
    .map(text);
  const extents = pos.map((p) => expr.num(p, env)),
    lanes = product(extents);
  if (kw.size || !ids.length || ids.length !== extents.length || extents.some((x) => x < 1) || lanes > 4096)
    return fail(loop, "Expected 1 to 4,096 parallel elements.");
  let work = 0,
    uncertain = false;
  const traffic = [0, 0],
    reads = new Set<string>(),
    writes = new Set<string>(),
    ops = new Set(["Parallel"]);
  function inspect(node: Node, e: Env, store = false) {
    walk(node, (c) => {
      expr.tick(c);
      if (c.name === "CallExpression") {
        const op = text(c.firstChild!);
        if (
          !/^T\.(abs|min|max|cast|Cast|reinterpret|if_then_else|alloc_var|infinity|u?int(8|16|32|64)|b?float(16|32)|exp|sqrt|rsqrt)$/.test(
            op,
          )
        )
          fail(c, "Unsupported SIMT expression " + op);
        ops.add(op.slice(2));
        work++;
      }
      if (c.name === "BinaryExpression") work++;
      if (c.name !== "MemberExpression" || !c.getChild("Subscript")) return;
      const t = storage(e, c, file) ?? fail(c, "Expected a SIMT tensor.");
      if (!["UB", "GM"].includes(t.space)) fail(c, "Expected UB or global memory.");
      const output = store && c.from === node.from && c.to === node.to;
      (output ? writes : reads).add(t.id);
      if (t.space === "GM") traffic[Number(output)] += widths.get(t.dtype)!;
      work++;
      try {
        const r = expr.region(c, e);
        if (product(r.extent) !== 1) fail(c, "Expected a scalar SIMT access.");
      } catch (error) {
        if (!(error instanceof SourceIssue) || !/Unresolved symbol|Missing control value/.test(error.message))
          throw error;
        uncertain = true;
      }
    });
  }
  function known(n: Node, e: Env) {
    try {
      return expr.value(n, e);
    } catch (error) {
      if (
        !(error instanceof SourceIssue) ||
        !/Unresolved symbol|Missing control value|Expected a safe integer|Unsupported expression/.test(
          error.message,
        )
      )
        throw error;
    }
  }
  function visit(block: Node, e: Env) {
    for (const c of children(block)) {
      expr.tick(c);
      if (c.name === ":") continue;
      if (c.name === "AssignStatement") {
        const { left, right } = assignment(c);
        if (left.length !== 1 || right.length !== 1) fail(c, "Expected a single SIMT assignment.");
        inspect(right[0], e);
        if (left[0].getChild("Subscript")) inspect(left[0], e, true);
        else if (left[0].name === "VariableName") {
          const id = text(left[0]),
            v = known(right[0], e);
          if (v === undefined) e.delete(id);
          else e.set(id, v);
        } else fail(c, "Unsupported SIMT target.");
      } else if (c.name === "IfStatement") {
        const parts = children(c);
        let fork = false;
        const changed = new Set<string>();
        for (let j = 0; j < parts.length; j += 3) {
          const other = parts[j].name === "else";
          const arm = parts[j + (other ? 1 : 2)];
          if (!other) inspect(parts[j + 1], e);
          const condition = other ? 1 : known(parts[j + 1], e);
          if (condition === undefined) fork = uncertain = true;
          else if (!condition) continue;
          // Count both alternatives when a data predicate cannot be resolved from launch inputs.
          if (fork) {
            visit(arm, new Map(e));
            walk(arm, (n) => {
              if (n.name === "AssignStatement")
                for (const v of assignment(n).left) if (v.name === "VariableName") changed.add(text(v));
            });
          } else visit(arm, e);
          if (condition !== undefined) break;
        }
        for (const name of changed) e.delete(name);
      } else fail(c, "Unsupported statement in parallel scope.");
    }
  }
  for (let lane = 0; lane < lanes; lane++) {
    let index = lane;
    const e = new Map(env);
    for (let i = ids.length - 1; i >= 0; i--) {
      e.set(ids[i], index % extents[i]);
      index = Math.floor(index / extents[i]);
    }
    visit(body(loop), e);
  }
  return { work, reads: [...reads], writes: [...writes], ops: [...ops], traffic, uncertain };
}
