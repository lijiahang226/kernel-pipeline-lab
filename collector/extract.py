"""Static TileLang / Ascend C extraction. Source files are parsed as data."""

import ast
import json
import math
import operator
import re
import sys
from collections import defaultdict

BINARY = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod,
    ast.BitAnd: operator.and_,
    ast.RShift: operator.rshift,
    ast.Eq: operator.eq,
    ast.NotEq: operator.ne,
    ast.Lt: operator.lt,
    ast.LtE: operator.le,
    ast.Gt: operator.gt,
    ast.GtE: operator.ge,
}
WIDTH = {
    "float": 4,
    "float32": 4,
    "float16": 2,
    "half": 2,
    "bfloat16": 2,
    "bfloat16_t": 2,
    "fp8_e4_t": 1,
    "float8_e4m3fn": 1,
}
for size in (8, 16, 32, 64):
    for sign in ("", "u"):
        for suffix in ("", "_t"):
            WIDTH[f"{sign}int{size}{suffix}"] = size // 8


def need(test, why):
    if not test:
        raise ValueError(why)


def value(expr, env):
    if isinstance(expr, str):
        expr = ast.parse(expr.strip(), mode="eval").body
    if isinstance(expr, ast.Constant) and type(expr.value) is int:
        result = expr.value
    elif isinstance(expr, ast.Name):
        result = env[expr.id]
    elif isinstance(expr, ast.UnaryOp) and isinstance(expr.op, ast.USub):
        result = -value(expr.operand, env)
    elif isinstance(expr, ast.BinOp) and type(expr.op) in BINARY:
        result = BINARY[type(expr.op)](value(expr.left, env), value(expr.right, env))
    elif isinstance(expr, ast.Compare) and len(expr.ops) == 1 and type(expr.ops[0]) in BINARY:
        return BINARY[type(expr.ops[0])](value(expr.left, env), value(expr.comparators[0], env))
    elif isinstance(expr, ast.BoolOp) and isinstance(expr.op, ast.And):
        return all(value(e, env) for e in expr.values)
    elif isinstance(expr, ast.Call) and fn(expr) == "ceildiv" and len(expr.args) == 2:
        a, b = [value(e, env) for e in expr.args]
        result = (a + b - 1) // b
    else:
        raise KeyError(ast.unparse(expr)[:70])
    need(abs(result) <= 2**53 - 1, "Integer outside supported range")
    return result


def fn(node):
    if isinstance(node, ast.Call):
        return fn(node.func)
    if isinstance(node, ast.Attribute):
        return node.attr
    return getattr(node, "id", "")


def base(node):
    return fn(node.value if isinstance(node, ast.Subscript) else node)


def call(node, name):
    return isinstance(node, ast.Call) and fn(node) == name


def bindings(statements, env):
    for node in statements:
        if isinstance(node, ast.Assign) and len(node.targets) == 1:
            dst, src = node.targets[0], node.value
            pairs = (
                zip(dst.elts, src.elts)
                if isinstance(dst, ast.Tuple) and isinstance(src, ast.Tuple)
                else [(dst, src)]
            )
            for name, expr in pairs:
                if isinstance(name, ast.Name):
                    try:
                        actual = value(expr, env)
                    except KeyError:
                        continue
                    need(name.id not in env or env[name.id] == actual, "Conflicting constant " + name.id)
                    env[name.id] = actual


class Source:
    def __init__(self, source, kernel, params, active):
        tree = ast.parse(source)
        funcs = [f for f in ast.walk(tree) if isinstance(f, ast.FunctionDef)]
        hits = [
            f
            for f in funcs
            if any(fn(d) == "prim_func" for d in f.decorator_list) and kernel in (f.name, f.name + "_kernel")
        ]
        need(len(hits) == 1, "Expected one @T.prim_func matching " + kernel)
        entry = hits[0]
        self.env = params.copy()
        self.params = params
        self.active = active
        self.macros = {f.name: f for f in funcs if any(fn(d) == "macro" for d in f.decorator_list)}
        bindings(tree.body, self.env)
        for f in funcs:
            if entry in f.body:
                bindings(f.body[: f.body.index(entry)], self.env)
        self.conditions = []
        self.buffers = {}
        self.copies = []
        self.vectors = []
        self.slots = {}
        self.iteration = None
        self.rows = 1
        self.tasks = None
        self.walk(entry.body, False)
        need(len(self.copies) <= 96 and len(self.buffers) <= 64, "Too many transfers or buffers")
        need(
            self.tasks and self.buffers and self.copies and self.vectors,
            "Missing kernel, UB, transfer or SIMD operation",
        )
        if self.iteration:
            need(all(e["loop"] for e in self.vectors), "Only copies may precede the repeated body")

    def walk(self, statements, loop):
        for node in statements:
            if isinstance(node, ast.With):
                context = node.items[0].context_expr
                if call(context, "Kernel"):
                    need(self.tasks is None, "Multiple kernel scopes")
                    self.tasks = value(context.args[0], self.env)
                    self.walk(node.body, loop)
                elif call(context, "SimdVF"):
                    self.vector(node, {}, "Vector", node.lineno, loop)
                else:
                    raise ValueError(f"Unsupported scope at Python L{node.lineno}")
            elif isinstance(node, ast.Assign):
                name, expr = fn(node.targets[0]), node.value
                if call(expr, "alloc_shared"):
                    dims = [value(d, self.env) for d in expr.args[0].elts]
                    dtype = expr.args[1].value if isinstance(expr.args[1], ast.Constant) else fn(expr.args[1])
                    need(name not in self.buffers and all(x > 0 for x in dims), "Bad UB allocation " + name)
                    self.buffers[name] = (dims, dtype, node.lineno)
                elif (
                    isinstance(expr, ast.BinOp)
                    and isinstance(expr.op, ast.Mod)
                    and fn(expr.left) == self.iteration
                ):
                    self.slots[name] = value(expr.right, self.env)
                    need(1 <= self.slots[name] <= 16, "Expected 1 to 16 rotating slots")
                else:
                    bindings([node], self.env)
            elif isinstance(node, ast.For):
                if fn(node.iter).lower() == "unroll" and all(
                    isinstance(n, ast.Expr) and fn(n.value) in ("ascend_set_flag", "ascend_wait_flag")
                    for n in node.body
                ):
                    continue
                need(
                    fn(node.iter).lower() == "serial" and self.iteration is None and len(node.iter.args) == 1,
                    f"Expected a single zero-based serial loop at Python L{node.lineno}",
                )
                self.iteration = fn(node.target)
                self.rows = value(node.iter.args[0], self.env)
                need(1 <= self.rows <= 16, "Choose a launch with 1 to 16 iterations")
                self.walk(node.body, True)
            elif isinstance(node, ast.If):
                try:
                    take = value(node.test, self.env)
                except KeyError:
                    need(
                        self.active and not node.orelse,
                        f"Unresolved branch at Python L{node.lineno}. Supply --params or confirm one-sided guards with --active.",
                    )
                    self.conditions.append(f"L{node.lineno} · {ast.unparse(node.test)}")
                    take = True
                self.walk(node.body if take else node.orelse, loop)
            elif isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):
                c = node.value
                if fn(c) == "copy":
                    self.copy(c, loop)
                elif fn(c) in self.macros:
                    macro = self.macros[fn(c)]
                    vf = [
                        n
                        for n in macro.body
                        if isinstance(n, ast.With) and call(n.items[0].context_expr, "SimdVF")
                    ]
                    need(
                        len(vf) == 1 and len(macro.body) == 1 and not c.keywords,
                        "Expected a single SIMD block in macro " + fn(c),
                    )
                    alias = {p.arg: base(a) for p, a in zip(macro.args.args, c.args)}
                    self.vector(vf[0], alias, fn(c), c.lineno, loop)
                else:
                    need(
                        fn(c) in ("ascend_set_flag", "ascend_wait_flag", "assume"),
                        f"Unsupported operator at Python L{node.lineno}",
                    )
            elif not isinstance(node, ast.Expr):
                raise ValueError(f"Unsupported statement at Python L{node.lineno}")

    def copy(self, c, loop):
        src, dst = c.args[:2]
        load = base(dst) in self.buffers
        gm, ub = (src, dst) if load else (dst, src)
        key = base(ub)
        need(key in self.buffers and base(gm) not in self.buffers, "Expected a GM / UB transfer")
        dims, dtype, _ = self.buffers[key]
        slots, size = 1, WIDTH[dtype]
        indices = []
        if isinstance(ub, ast.Subscript):
            indices = ub.slice.elts if isinstance(ub.slice, ast.Tuple) else [ub.slice]
        need(len(indices) <= len(dims), "Too many UB indices")
        for i, d in enumerate(dims):
            if i >= len(indices):
                size *= d
                continue
            expr = indices[i]
            if isinstance(expr, ast.Slice):
                need(
                    expr.step is None and (expr.lower is None or value(expr.lower, self.env) == 0),
                    "Only consecutive prefix slices are supported",
                )
                n = d if expr.upper is None else value(expr.upper, self.env)
                need(0 < n <= d and (n == d or size == WIDTH[dtype]), "Non-contiguous or invalid UB slice")
                size *= n
            else:
                slots = self.slots.get(fn(expr))
                if (
                    isinstance(expr, ast.BinOp)
                    and isinstance(expr.op, ast.Mod)
                    and fn(expr.left) == self.iteration
                ):
                    slots = value(expr.right, self.env)
                need(loop and i == 0 and slots == d, f"Unsupported slot at Python L{c.lineno}")
        self.copies.append(
            dict(
                python=c.lineno,
                load=load,
                key=key,
                gm=base(gm),
                slots=slots,
                size=size,
                loop=loop,
                region=ast.unparse(gm),
            )
        )

    def vector(self, node, alias, title, line, loop):
        reads, writes = set(), set()
        for c in ast.walk(node):
            if isinstance(c, ast.Call) and fn(c) in ("vld", "vsts"):
                name = base(c.args[0])
                key = alias.get(name, name)
                need(key in self.buffers, f"Unknown SIMD buffer at Python L{c.lineno}")
                (reads if fn(c) == "vld" else writes).add(key)
        need(reads and writes, f"Unresolved SIMD reads or writes at Python L{line}")
        self.vectors.append(dict(python=line, title=title, reads=reads, writes=writes, loop=loop))


UB = re.compile(r"__ubuf__\s+(\w+)\s*\*\)\s*buf_dyn_shmem\s*\)\s*\[([^\]]+)\]")
GLOBAL = re.compile(r"__global__\s+__vector__\s+void\s+(\w+)\s*\(")
VECTOR = re.compile(r"__simd_vf__\s+inline\s+void\s+(\w+)\s*\(")
FLAG = re.compile(r"asc_sync_(wait|notify)\(PIPE_(\w+),\s*PIPE_(\w+),\s*static_cast<event_t>\((.+)\)\);")
LOOP = re.compile(r"for\s*\(int32_t\s+(\w+)\s*=\s*0;\s*\1\s*<\s*(.+);\s*\+\+\1\)\s*\{")
COPY = re.compile(r"asc_copy_(gm2ub|ub2gm)_align\((.*)\);")


def arguments(s):
    parts = []
    level = start = 0
    for i, char in enumerate(s):
        if char in "([":
            level += 1
        elif char in ")]":
            level -= 1
        elif char == "," and level == 0:
            parts.append(s[start:i].strip())
            start = i + 1
    need(level == 0, "Unbalanced DMA call")
    return [*parts, s[start:].strip()]


def block(lines, name, env):
    active = False
    stack = []
    for line, text in enumerate(lines, 1):
        text = text.strip()
        if not active:
            if re.search(r"\bvoid\s+" + re.escape(name) + r"\s*\(", text) and text.endswith("{"):
                active = True
            continue
        if not text or text.startswith("#pragma"):
            continue
        if text == "}":
            if not stack:
                return
            stack.pop()
            continue
        if text == "} else {":
            need(stack and stack[-1][0] == "if", f"Unmatched else at L{line}")
            pred = stack[-1][1]
            stack[-1] = ("if", not pred if pred is not None else None, True)
            continue
        if text.endswith("{"):
            loop = LOOP.fullmatch(text)
            test = re.fullmatch(r"if\s*\((.*)\)\s*\{", text)
            if loop:
                stack.append(("for", loop[1], loop[2]))
            elif test:
                try:
                    pred = bool(value(test[1].replace("&&", " and "), env))
                except (KeyError, SyntaxError):
                    pred = None
                stack.append(("if", pred, False))
            else:
                raise ValueError(f"Unknown control flow at generated L{line}")
            continue
        if any(s[0] == "if" and s[1] is False for s in stack):
            continue
        if re.search(r"\basc_(?:sync_|copy_)|_simd_vf_\d+\(", text):
            need(not any(s == ("if", None, True) for s in stack), f"Ambiguous branch at generated L{line}")
        yield line, text, {s[1]: value(s[2], env) for s in stack if s[0] == "for"}
    raise ValueError("Missing or incomplete generated function " + name)


def addresses(expr, source, extra=None):
    dtype, index = expr
    env = {**source.env, **(extra or {})}
    env.pop(source.iteration, None)
    expr = ast.parse(index.strip(), mode="eval").body
    for i in range(max(source.rows, 2, *source.slots.values())):
        if source.iteration:
            env[source.iteration] = i
        yield WIDTH[dtype] * value(expr, env)


def match_copy(match, buffers, source, copies, line, loop):
    load = match[1] == "gm2ub"
    args = arguments(match[2])
    ub, gm = args[:2] if load else args[1::-1]
    ref = re.search(r"\b([a-zA-Z_]\w*)\s*\[", gm)
    need(ref and len(UB.findall(ub)) == 1 and args[2] == "1", f"Unsupported DMA form at L{line}")
    need(len(args) >= 6, f"Missing DMA arguments at L{line}")
    volume = value(args[3], source.env)
    candidates = [
        c
        for c in copies
        if c["load"] == load
        and c["gm"] == ref[1]
        and c["size"] == volume
        and (c["loop"] == loop or not source.iteration)
    ]
    need(len(candidates) == 1, f"Expected one Python transfer matching {ref[1]} ({volume} B) at L{line}")
    c = candidates[0]
    copies.remove(c)
    key, slots = c["key"], c["slots"]
    dims, dtype, lineno = source.buffers[key]
    size = WIDTH[dtype] * math.prod(dims) // slots
    ub_access = UB.findall(ub)[0]
    need(WIDTH[ub_access[0]] == WIDTH[dtype], "Element width mismatch for " + key)
    offsets = list(addresses(ub_access, source))
    need(
        all(x == offsets[0] + i % slots * size for i, x in enumerate(offsets)),
        f"Slot stride or index differs for {key} at L{line}",
    )
    desc = dict(
        id=key,
        slots=slots,
        bytes=size,
        offset=offsets[0],
        note=f"{dtype} · {' × '.join(map(str, dims))} · Python L{lineno}",
    )
    need(key not in buffers or desc == buffers[key], f"Inconsistent UB address for {key}")
    buffers[key] = desc
    return c


def vector_access(lines, vf, source, buffers):
    reads, writes = set(), set()
    for line, text, loops in block(lines, vf, source.env):
        if "buf_dyn_shmem" not in text:
            continue
        accesses = list(UB.finditer(text))
        need(len(accesses) == text.count("buf_dyn_shmem"), f"Unrecognized vector address at L{line}")
        for access in accesses:
            op = re.findall(r"simd_inst::(vlds?\w*|vsts?\w*)", text[: access.start()])
            need(op, f"Unrecognized memory operation at L{line}")
            # Check both loop extremes for the affine vector addresses emitted by this lowering.
            for variables in [dict.fromkeys(loops, 0), {k: v - 1 for k, v in loops.items()}]:
                offsets = list(addresses(access.groups(), source, variables))
                hits = []
                for key, desc in buffers.items():

                    def contains(i, offset):
                        begin = desc["offset"] + i % desc["slots"] * desc["bytes"]
                        return begin <= offset < begin + desc["bytes"]

                    if all(contains(i, x) for i, x in enumerate(offsets)):
                        hits.append(key)
                need(len(hits) == 1, f"Unmapped vector access at generated L{line}")
                (reads if op[-1].startswith("vld") else writes).add(hits[0])
    return reads, writes


def layout(steps):
    depth = {}
    groups = defaultdict(list)
    for s in steps:
        x = max((depth[k] + 1 for k in s["reads"]), default=0)
        s["x"] = x
        groups[x].append(s)
        for k in s["writes"] + s.get("updates", []):
            depth[k] = x
    height = max(map(len, groups.values()))
    titles = []
    for i in range(len(groups)):
        col = groups[i]
        for j, s in enumerate(col):
            s["y"] = height - len(col) + 2 * j
        titles.append({"MTE2": "Read", "MTE3": "Write", "VECTOR": "Compute"}.get(col[0]["pipe"], "Stage"))
    return titles


def guards(events, steps, buffers, source):
    def closest(pipe, bound, before):
        seq = reversed(steps) if before else steps
        items = [s for s in seq if s["pipe"] == pipe and (s["line"] < bound if before else s["line"] > bound)]
        need(items, f"Missing {pipe} operation for synchronization at generated L{bound}")
        return items[0]

    for kind, a, b, line, expr, _ in events:
        if kind != "wait":
            continue
        drain = line > steps[-1]["line"]
        hits = [e for e in events if e[:3] == ("notify", a, b) and e[3] > steps[0]["line"]]

        def values(s):
            return [value(s, {**source.env, source.iteration or "i": i}) for i in range(16)]

        if not drain:
            hits = [e for e in hits if values(e[4]) == values(expr)]
        need(len(hits) == 1, f"Unpaired or ambiguous wait at generated L{line}")
        notify = hits[0]
        prev = closest(a, notify[3], True)
        protected = []
        if drain:
            target, why = "exit", "drain"
            note = f"Drain {a} → {b} events before kernel exit."
        else:
            nxt = closest(b, line, False)
            target = nxt["id"]
            if notify[3] > line:
                shared = set(prev["reads"]) & set(nxt["writes"])
                need(len(shared) == 1, f"Unsupported feedback path at generated L{line}")
                key = next(iter(shared))
                n = buffers[key]["slots"]
                need(values(expr) == [i % n for i in range(16)], f"Unexpected reuse channel for {key}")
                initial = [e for e in events if e[:3] == ("notify", a, b) and e[3] < steps[0]["line"]]
                seed = set()
                for e in initial:
                    bound = e[5].get(e[4], 1)
                    need(1 <= bound <= 16, "Invalid priming loop")
                    for i in range(bound):
                        seed.add(value(e[4], {**source.env, **({e[4]: i} if e[4] in e[5] else {})}))
                need(set(range(n)) <= seed, f"Missing initial reuse signals at generated L{line}")
                why = "reuse"
                boundary = min(
                    (e[3] for e in events if e[0] == "wait" and e[2] == b and e[3] > line), default=prev["line"]
                )
                protected = [
                    k
                    for s in steps
                    if s["pipe"] == b and line < s["line"] < boundary
                    for k in s["writes"]
                    if k in prev["reads"] and buffers[k]["slots"] == n
                ]
                names = ", ".join(protected) if len(protected) < 4 else f"{len(protected)} buffers"
                note = f"{a} releases {names} before {b} reuses the slot after {n} iterations."
            else:
                why = "ready"
                note = f"Wait for {a} through {prev['title']} before {nxt['title']}."
        yield {
            "from": prev["id"],
            "to": target,
            "line": line,
            "kind": why,
            "note": note,
            **({"protects": protected} if protected else {}),
        }


def extract(py, generated, params, active):
    generated = re.sub(r"//[^\n]*|/\*.*?\*/", lambda m: "\n" * m[0].count("\n"), generated, flags=re.S)
    symbols = GLOBAL.findall(generated)
    need(len(symbols) == 1, "Expected one generated Ascend vector kernel")
    kernel = symbols[0]
    source = Source(py, kernel, params, active)
    lines = generated.splitlines()
    functions = set(VECTOR.findall(generated))
    pending = list(source.copies)
    buffers, actions, events = {}, [], []
    for line, text, loops in block(lines, kernel, source.env):
        loop = source.iteration in loops
        if loop:
            need(loops == {source.iteration: source.rows}, f"Loop trip count differs at L{line}")
        copy = COPY.fullmatch(text)
        vf = re.fullmatch(r"(\w+)\(.*\);", text)
        flag = FLAG.fullmatch(text)
        if flag:
            op, a, b, expr = flag.groups()
            a, b = ["VECTOR" if pipe == "V" else pipe for pipe in (a, b)]
            events.append((op, a, b, line, expr, loops))
        elif copy or (vf and vf[1] in functions):
            need(not loops or loop, f"Unexpected generated loop at L{line}")
            if copy:
                c = match_copy(copy, buffers, source, pending, line, loop)
                actions.append((line, c))
            else:
                actions.append((line, vf[1]))
        elif re.search(r"\basc_(?:sync_|copy_)|_simd_vf_\d+\(|buf_dyn_shmem\[", text):
            raise ValueError(f"Unrecognized event or transfer at L{line}")
    need(
        len(actions) <= 96 and len(buffers) <= 64 and len(events) <= 384,
        "Too many operations for the flow view",
    )
    need(
        not pending and set(source.buffers) == set(buffers),
        "Unmatched T.copy or UB allocation without a DMA address",
    )
    steps, regions = [], defaultdict(dict)
    vectors = list(source.vectors)
    for line, action in actions:
        if isinstance(action, str):
            reads, writes = vector_access(lines, action, source, buffers)
            candidates = [v for v in vectors if (v["reads"], v["writes"]) == (reads, writes)]
            need(len(candidates) == 1, f"Missing or ambiguous SIMD match at L{line}")
            v = candidates[0]
            vectors.remove(v)
            title = v["title"].strip("_").replace("_", " ").capitalize()
            step = dict(
                python=v["python"],
                title=title,
                pipe="VECTOR",
                reads=sorted(reads),
                writes=sorted(writes - reads),
                updates=sorted(reads & writes),
            )
            tag = "vf"
        else:
            key, load, gm = action["key"], action["load"], action["gm"]
            variants = regions[gm]
            rank = variants.setdefault(action["region"], len(variants) + 1)
            name = gm if rank == 1 else gm + "_" + str(rank)
            tag = "in" if load else "out"
            step = dict(
                python=action["python"],
                title=("Load " if load else "Store ") + gm,
                pipe="MTE2" if load else "MTE3",
                reads=[] if load else [key],
                writes=[key] if load else [],
                region=name,
                bytes=action["size"],
            )
            if source.iteration and not action["loop"]:
                step["once"] = 1
        steps.append(dict(step, id=tag + str(len(steps) + 1), line=line))
    need(not vectors, "Missing generated SIMD function")
    iteration = source.iteration or "iteration"
    vf_lines = [i for i, t in enumerate(lines, 1) if t.strip().split("(")[0] in functions]
    meta = dict(
        iteration=iteration,
        conditions=source.conditions,
        excluded=[i for i in vf_lines if not any(step["line"] == i for step in steps)],
        parameters=", ".join(f"{k}={v}" for k, v in sorted(params.items())) or "Static",
    )
    return dict(
        name=kernel.removesuffix("_kernel"),
        kernel=kernel,
        extraction=meta,
        tasks=source.tasks,
        rows=source.rows,
        columns=layout(steps),
        steps=steps,
        buffers=list(buffers.values()),
        guards=list(guards(events, steps, buffers, source)),
        context="Extracted · active path only · uniform inputs"
        if source.conditions
        else "Extracted · uniform inputs",
    )


def parse_params(raw):
    params = {}
    if raw:
        for part in raw.split(","):
            key, sep, val = part.strip().partition("=")
            need(
                sep
                and re.fullmatch(r"[a-zA-Z_]\w{0,39}", key)
                and re.fullmatch(r"\d{1,10}", val)
                and key not in params,
                "Use distinct key=integer parameters",
            )
            params[key] = int(val)
    return params


if __name__ == "__main__":
    try:
        job = json.load(sys.stdin.buffer)
        result = extract(job["source"], job["generated"], parse_params(job["params"]), job["active"])
        print(json.dumps(result, allow_nan=False))
    except KeyError as exc:
        sys.exit("Unresolved name or expression " + str(exc) + ". Check --params and source syntax.")
    except (
        ValueError,
        SyntaxError,
        AttributeError,
        IndexError,
        TypeError,
        ArithmeticError,
        RecursionError,
    ) as exc:
        sys.exit(str(exc)[:360])
