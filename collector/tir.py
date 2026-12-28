"""Read the indexed TIRX graph written by tvm.ir.save_json. No TVM imports."""

import hashlib
import json
import math
import operator
import re
import sys

OPS = {
    "Add": operator.add,
    "Mul": operator.mul,
    "Sub": operator.sub,
    "FloorMod": operator.mod,
    "FloorDiv": operator.floordiv,
    "Min": min,
    "Max": max,
    "LT": operator.lt,
    "LE": operator.le,
    "EQ": operator.eq,
    "GE": operator.ge,
    "GT": operator.gt,
    "NE": operator.ne,
    "And": lambda a, b: int(bool(a and b)),
    "Or": lambda a, b: int(bool(a or b)),
}
SPACES = {
    "global": "GM",
    "shared.dyn": "UB",
    "shared": "UB",
    "shared.l1": "L1",
    "shared.l0a": "L0A",
    "shared.l0b": "L0B",
    "shared.l0c": "L0C",
}
ROUTES = {
    ("GM", "UB"): ("Vector", "MTE2"),
    ("UB", "GM"): ("Vector", "MTE3"),
    ("GM", "L1"): ("Cube", "MTE2"),
    ("UB", "L1"): ("Vector", "MTE3"),
    ("L1", "L0A"): ("Cube", "MTE1"),
    ("L1", "L0B"): ("Cube", "MTE1"),
    ("L0C", "UB"): ("Cube", "FIXP"),
    ("L0C", "GM"): ("Cube", "FIXP"),
}


def require(ok, why):
    if not ok:
        raise ValueError(why)


def integer(n):
    require(type(n) in (int, bool) and abs(n) <= 2**53 - 1, "Expected a safe integer")
    return int(n)


def unique(items):
    return list(dict.fromkeys(items))


def fields(obj):
    out = {}
    for k, v in obj:
        require(k not in out, "Duplicate JSON key")
        out[k] = v
    return out


class TIR:
    def __init__(self, graph, inputs, block):
        self.nodes = graph["nodes"]
        require(isinstance(self.nodes, list) and 0 < len(self.nodes) <= 250000, "Invalid node table")
        self.fuel = 500000
        self.block = integer(block)
        self.root = self.data(graph["root_index"], "tirx.PrimFunc")
        attrs = self.data(self.root["attrs"], "ir.DictAttrs")["__dict__"]
        self.name = self.string(self.mapping(attrs)["global_symbol"])
        self.buffers = {}
        self.bound = {}
        self.inputs = inputs
        require(isinstance(inputs, dict), "Expected a launch input object")
        self.consumed = set()
        self.blocks = self.sids = None
        self.paths = []

    def node(self, i):
        require(type(i) is int and 0 <= i < len(self.nodes), f"Invalid node reference {i}")
        self.fuel -= 1
        require(self.fuel >= 0, "TIR traversal budget exceeded")
        return self.nodes[i]

    def data(self, i, kind=None):
        n = self.node(i)
        if kind:
            require(n["type"] == kind, f"Expected {kind} at node {i}")
        return n.get("data")

    def string(self, i):
        s = self.data(i, "ffi.String")
        require(isinstance(s, str) and len(s) <= 2048, "Invalid string")
        return s

    def array(self, i):
        items = self.data(i, "ffi.Array")
        require(isinstance(items, list), "Expected indexed array")
        return items

    def mapping(self, i):
        items = self.data(i, "ffi.Map")
        require(len(items) % 2 == 0, "Invalid attribute map")
        return {self.string(k): v for k, v in zip(items[::2], items[1::2])}

    def call(self, i):
        d = self.data(i, "tirx.Call")
        return self.data(d["op"], "ir.Op"), self.array(d["args"])

    def input(self, name):
        require(name in self.inputs, "Missing launch input " + name)
        self.consumed.add(name)
        return self.inputs[name]

    def val(self, i):
        n = self.node(i)
        t = n["type"]
        d = n.get("data")
        if t == "ir.IntImm":
            return integer(d["value"])
        if t == "tirx.Var":
            return self.bound[i] if i in self.bound else integer(self.input(self.string(d["name"])))
        if t == "tirx.Cast" and re.fullmatch(r"u?int(32|64)", d["dtype"]):
            value = self.val(d["value"])
            bits = int(d["dtype"][-2:])
            lo = 0 if d["dtype"].startswith("u") else -(1 << (bits - 1))
            require(lo <= value < lo + (1 << bits), f"Overflow in cast at node {i}")
            return value
        if t == "tirx.BufferLoad":
            b = self.data(d["buffer"], "tirx.Buffer")
            idx = self.array(d["indices"])
            require(len(idx) == 1, "Only scalar lookups in control arrays are supported")
            seq = self.input(self.string(b["name"]))
            pos = self.val(idx[0])
            require(isinstance(seq, list) and 0 <= pos < len(seq), "Missing control element")
            return integer(seq[pos])
        if t.startswith("tirx.") and t[5:] in OPS:
            return integer(OPS[t[5:]](self.val(d["a"]), self.val(d["b"])))
        raise ValueError(f"Unresolved scalar node {i} ({t})")

    def buf(self, i):
        d = self.data(i, "tirx.Buffer")
        key = "b" + str(d["data"])
        scope = self.string(
            self.data(self.data(d["data"], "tirx.Var")["type_annotation"], "ir.PointerType")["storage_scope"]
        )
        require(scope in SPACES, "Unsupported storage " + scope)
        shape = [self.val(k) for k in self.array(d["shape"])]
        width = re.fullmatch(r"(?:b?float|u?int)(8|16|32|64)", d["dtype"])
        require(width and all(x > 0 for x in shape), "Unsupported element type or shape")
        desc = dict(
            id=key,
            name=self.string(d["name"]),
            space=SPACES[scope],
            dtype=d["dtype"],
            bytes=integer(math.prod(shape) * int(width[1]) // 8),
        )
        if key in self.buffers:
            require(self.buffers[key] == desc, f"Ambiguous storage view at node {i}")
        self.buffers[key] = desc
        return desc, shape

    def region(self, i):
        name, args = self.call(i)
        require(name == "tl.region", "Expected tl.region")
        ref = self.data(args[0], "tirx.BufferLoad")
        buf, shape = self.buf(ref["buffer"])
        start = [self.val(j) for j in self.array(ref["indices"])]
        extent = [self.val(j) for j in args[2:]]
        require(
            0 < len(extent) <= 8
            and len(extent) == len(start) == len(shape)
            and all(0 <= a < a + n <= s for a, n, s in zip(start, extent, shape)),
            f"Region outside {buf['name']} at node {i}",
        )
        size = buf["bytes"] // math.prod(shape) * math.prod(extent)
        return buf, size, (start, extent)

    def push(self, i, kind, role, pipe, title, reads, writes, **extra):
        d = self.data(i)
        span = self.node(d["span"])
        line = span["data"]["line"] if span["type"] == "ir.Span" else None
        record = dict(
            node=i,
            kind=kind,
            role=role,
            pipe=pipe,
            title=title,
            reads=unique(reads),
            writes=unique(writes),
            path=" / ".join(self.paths) or "Block",
            **extra,
        )
        if line:
            record["line"] = line
        self.steps.append(record)
        self.initialized.update(writes)
        require(len(self.steps) <= 512, "Select a smaller launch (up to 512 operations per block)")

    def tile(self, i, call):
        op, args = self.call(call)
        if op == "tirx.assume":
            require(self.val(args[0]), f"Violated assumption at node {i}")
            return
        attrs = self.mapping(self.data(call)["annotations"])
        if op == "tl.tileop.gemm":
            a, b, c = [self.region(r)[0] for r in args[:3]]
            require(
                (a["space"], b["space"], c["space"]) == ("L0A", "L0B", "L0C") and len(args) == 13,
                f"Expected explicit L0 GEMM at node {i}",
            )
            clear = self.val(args[9])
            require(clear in (0, 1), "Unknown accumulator mode")
            dims = [self.val(k) for k in args[5:8]]
            self.push(
                i,
                "gemm",
                "Cube",
                "CUBE",
                ("GEMM " if clear else "Accumulate ") + c["name"],
                [a["id"], b["id"]] + ([] if clear else [c["id"]]),
                [c["id"]],
                dims=dims,
            )
            return
        require(op == "tl.tileop.ascend_copy" and len(args) == 2, f"Unsupported operation {op} at node {i}")
        a, na, ra = self.region(args[0])
        b, nb, rb = self.region(args[1])
        route = a["space"], b["space"]
        require(route in ROUTES, "Unsupported copy " + " → ".join(route))
        role, pipe = ROUTES[route]
        dual = "dual_dst_ctl" in attrs
        if dual:
            require(self.val(attrs["dual_dst_ctl"]) in (1, 2), "Unknown dual destination")
        src, dst = a["id"], b["id"]
        reads = [src]
        if nb < b["bytes"] and b["space"] != "GM" and dst in self.initialized:
            reads.append(dst)
        title = (
            "Load " + a["name"]
            if a["space"] == "GM"
            else "Store " + b["name"]
            if b["space"] == "GM"
            else a["name"] + " → " + b["name"]
        )
        gm = ra if a["space"] == "GM" else rb if b["space"] == "GM" else None
        volume = na if a["space"] == "GM" else nb
        if dual and route == ("L0C", "UB"):
            volume = na
        self.push(i, "copy", role, pipe, title, reads, [dst], bytes=volume, dual=dual, gm=gm)

    def simd(self, i):
        reads, writes, ops = [], [], []

        def visit(j):
            n = self.node(j)
            t, d = n["type"], n.get("data")
            if t == "tirx.Call":
                name, args = self.call(j)
                if name == "tl.access_ptr":
                    ref = self.data(args[0], "tirx.BufferLoad")
                    buf, _ = self.buf(ref["buffer"])
                    require(buf["space"] == "UB", "Expected SIMD pointer to UB")
                    mode = self.val(args[-1])
                    require(mode in (1, 2, 3), "Unknown SIMD access mask")
                    if mode & 1:
                        reads.append(buf["id"])
                    if mode & 2:
                        writes.append(buf["id"])
                    return
                require(name.startswith("tl.simd."), "Unsupported SIMD intrinsic " + name)
                ops.append(name.rsplit(".", 1)[-1])
                for a in args:
                    visit(a)
            elif t.startswith("tirx.") and t[5:] in OPS:
                visit(d["a"])
                visit(d["b"])
            elif t == "tirx.SeqStmt":
                for a in self.array(d["seq"]):
                    visit(a)
            elif t == "tirx.For":
                # Aggregate register iterations in one SIMD scope, keeping empty slices separate.
                extent = self.val(d["extent"])
                require(extent >= 0, "Negative SIMD extent")
                if extent > 0:
                    visit(d["body"])
            elif t == "tirx.AttrStmt":
                visit(d["body"])
            elif t in ("tirx.Evaluate", "tirx.Bind", "tirx.Cast"):
                visit(d["value"])
            else:
                require(
                    t in ("tirx.Var", "ir.IntImm", "ir.FloatImm", "tirx.StringImm"),
                    "Unsupported SIMD node " + t,
                )

        visit(self.data(i)["body"])
        outputs = unique(writes)
        if not reads and outputs and self.steps:
            before = self.steps[-1]
            if (
                before["kind"] == "copy"
                and before["writes"] == outputs
                and before["bytes"] < self.buffers[outputs[0]]["bytes"]
            ):
                reads.extend(outputs)
        title = "SIMD " + ", ".join(self.buffers[k]["name"] for k in outputs)
        self.push(i, "simd", "Vector", "VECTOR", title, reads, writes, ops=unique(ops))

    def walk(self, i):
        n = self.node(i)
        t, d = n["type"], n.get("data")
        if t == "tirx.SBlockRealize":
            require(self.val(d["predicate"]), "Unsupported SBlock predicate")
            self.walk(d["block"])
        elif t == "tirx.SBlock":
            if self.string(d["name_hint"]) == "SIMD_VF":
                self.simd(i)
            else:
                require(self.node(d["init"])["type"] == "None", "Unsupported SBlock initialization")
                for b in self.array(d["alloc_buffers"]):
                    self.buf(b)
                self.walk(d["body"])
        elif t == "tirx.SeqStmt":
            for j in self.array(d["seq"]):
                self.walk(j)
        elif t == "tirx.For":
            start, count = self.val(d["min"]), self.val(d["extent"])
            var = d["loop_var"]
            binding = self.node(d["thread_binding"])
            if binding["type"] == "tirx.IterVar":
                tag = self.string(binding["data"]["thread_tag"])
                require(start == 0 and tag in ("blockIdx.x", "cthread"), "Unsupported thread binding " + tag)
                if tag == "blockIdx.x":
                    self.blocks = count
                    self.bound[var] = self.block
                else:
                    self.sids = count
                    self.bound[var] = self.sid
                require(0 <= self.bound[var] < count, "Thread outside launch")
                self.walk(d["body"])
            else:
                require(
                    d["kind"] in (0, 3) and 0 <= count <= 512 and self.node(d["step"])["type"] == "None",
                    "Expected bounded serial or unrolled loop",
                )
                name = self.string(self.data(var)["name"])
                for it in range(start, start + count):
                    self.bound[var] = it
                    self.paths.append(f"{name}={it}")
                    self.walk(d["body"])
                    self.paths.pop()
            self.bound.pop(var, None)
        elif t == "tirx.IfThenElse":
            branch = d["then_case"] if self.val(d["condition"]) else d["else_case"]
            if self.node(branch)["type"] != "None":
                self.walk(branch)
        elif t == "tirx.Bind":
            expr = d["value"]
            if self.node(expr)["type"] == "tirx.Call" and self.call(expr)[0] == "tl.launch_thread_idx":
                return
            self.bound[d["var"]] = self.val(expr)
        elif t == "tirx.Evaluate":
            self.tile(i, d["value"])
        else:
            raise ValueError(f"Unsupported statement {t} at node {i}")

    def execute(self, sid):
        self.steps = []
        self.bound = {}
        self.initialized = set()
        self.sid = sid
        self.walk(self.root["body"])
        require(self.blocks and self.sids in (1, 2), "Expected blockIdx.x and cthread bindings")
        return self.steps

    def merge(self):
        lanes = [self.execute(0)]
        if self.sids == 2:
            lanes.append(self.execute(1))
        require(all(len(lane) == len(lanes[0]) for lane in lanes), "Divergent AIV control flow")
        steps = []
        for group in zip(*lanes):
            s = group[0]
            require(
                all(
                    t["node"] == s["node"]
                    and t["path"] == s["path"]
                    and (s["kind"] == "simd" or (t["writes"] == s["writes"] and t["reads"][0] == s["reads"][0]))
                    for t in group
                ),
                "Divergent AIV operations",
            )
            if s["kind"] == "simd":
                active = [t for t in group if t["writes"]]
                require(all(t["writes"] or not t["reads"] for t in group), "Read-only SIMD scope")
                if not active:
                    continue
                require(all(t["writes"] == active[0]["writes"] for t in active), "Divergent vector writes")
                s["vectors"] = [j for j, t in enumerate(group) if t["writes"]]
                s["title"] = active[0]["title"]
                s["ops"] = unique(op for t in active for op in t["ops"])
                s["writes"] = active[0]["writes"]
                s["reads"] = unique(k for t in active for k in t["reads"])
            elif s["kind"] == "copy":
                src = self.buffers[s["reads"][0]]
                dst = self.buffers[s["writes"][0]]
                shared = s["dual"] or s["role"] == "Cube"
                if shared:
                    require(
                        all(t["bytes"] == s["bytes"] and t["gm"] == s["gm"] for t in group),
                        "Inconsistent shared DMA",
                    )
                else:
                    s["bytes"] = sum(t["bytes"] for t in group)
                s["reads"] = unique(k for t in group for k in t["reads"])
                if s["gm"]:
                    regions = [t["gm"] for t in (group[:1] if shared else group)]
                    if len(regions) == 2 and src["space"] == "GM":
                        (a, na), (b, nb) = regions
                        overlap = math.prod(
                            max(0, min(i + m, j + n) - max(i, j)) for i, m, j, n in zip(a, na, b, nb)
                        )
                        s["overlap"] = integer(overlap * (s["bytes"] // (math.prod(na) + math.prod(nb))))
                    s["region"] = hashlib.sha256(json.dumps(regions).encode()).hexdigest()
                del s["gm"]
                if {src["space"], dst["space"]} in ({"UB", "L1"}, {"L0C", "UB"}):
                    require(s["dual"], "Unrecognized cross-core transfer")
                    s["bridge"] = "Vector → Cube" if src["space"] == "UB" else "Cube → Vector"
            elif s["kind"] == "gemm":
                require(
                    all(t["dims"] == s["dims"] and t["reads"] == s["reads"] for t in group),
                    "Divergent Cube operands",
                )
            steps.append(s)
        require(
            steps and any(s["kind"] == "gemm" for s in steps) and any(s["kind"] == "simd" for s in steps),
            "No mixed Cube / SIMD path on this block",
        )
        unused = set(self.inputs) - self.consumed
        require(not unused, "Unused launch input(s) " + ", ".join(sorted(unused)))
        return dict(
            name=self.name,
            kernel=self.name + "_kernel",
            block=self.block,
            blocks=self.blocks,
            sids=self.sids,
            buffers=list(self.buffers.values()),
            steps=steps,
        )


def sites(source, report):
    name = re.findall(r"__global__\s+__mix__\(\s*1\s*,\s*(\d+)\s*\)\s+void\s+(\w+)\(", source)
    require(
        name == [(str(report["sids"]), report["kernel"])], "Generated mixed kernel name or AIV count differs"
    )
    result = []
    mmads = {}
    role = None
    for line, text in enumerate(source.splitlines(), 1):
        m = re.search(r"if ASC_IS_(AIC|AIV)\s*\{", text)
        if m:
            role = "Cube" if m[1] == "AIC" else "Vector"
        if "asc_mmad(" in text:
            args = text.strip().removesuffix(");").split(",")
            require(
                role == "Cube" and len(args) == 10 and re.fullmatch(r"\s*\(bool\)[01]", args[9]),
                f"Unsupported MMAD at generated L{line}",
            )
            m_dim, k_dim, n_dim = map(int, args[3:6])
            mmads.setdefault((m_dim, n_dim, k_dim, int(args[9][-1])), []).append(line)
        m = re.fullmatch(r"\s*asc_sync_intra_(arrive|wait)\(PIPE_(\w+),\s*(\d+)\);\s*", text)
        if m:
            require(role, "Unknown synchronization scope")
            result.append(dict(line=line, role=role, op=m[1], pipe=m[2], event=int(m[3])))
        elif "asc_sync_intra_" in text:
            raise ValueError(f"Dynamic synchronization channel at generated L{line}")
    for step in report["steps"]:
        if step["kind"] == "gemm":
            key = (*step["dims"], int(len(step["reads"]) == 2))
            require(key in mmads, f"No generated MMAD matches TIR node {step['node']}")
            step["mmad"] = mmads[key]
    return result


if __name__ == "__main__":
    try:
        job = json.load(sys.stdin.buffer, object_pairs_hook=fields)
        graph = json.loads(job["graph"], object_pairs_hook=fields)
        ir = TIR(graph, json.loads(job["inputs"], object_pairs_hook=fields), job["block"])
        result = ir.merge()
        result["sites"] = sites(job["generated"], result) if job.get("generated") else []
        print(json.dumps(result, allow_nan=False))
    except (
        ValueError,
        TypeError,
        KeyError,
        AttributeError,
        IndexError,
        ArithmeticError,
        RecursionError,
    ) as exc:
        sys.exit(str(exc)[:360])
