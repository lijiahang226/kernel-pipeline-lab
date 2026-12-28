import { collectCounters, summarizeCounters, isCounters } from "./counters.ts";
import {
  operatorWork,
  roofline,
  example as exampleRates,
  launchWork,
  timelineShares,
} from "../viewer/performance.ts";
import { statSync, readFileSync, writeFileSync, linkSync, unlinkSync } from "node:fs";
import { readInput, parsePipe, isCapture, projectPipe, kindOf, isInstruction } from "./pipe.ts";
import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { limit, decode, validate, pair } from "../viewer/trace.ts";
import { measure, differences } from "../viewer/analysis.ts";
import { analyze, isFlow } from "../viewer/flow.ts";
import { analyzeTir, isTir } from "../viewer/tir.ts";
import { agentBrief } from "../viewer/brief.ts";
import { compareReview, readOperator, readReport } from "../viewer/review-compare.ts";
import { findingLabels, reviewInput } from "../viewer/review.ts";
import { expand } from "./schedule.ts";

const help = `node collector/cli.mjs
  pipe trace.json [--info OpBasicInfo.csv [--log PROFILER.log]] [--artifact BINARY] --out CAPTURE
  instr trace.json [--info OpBasicInfo.csv [--log PROFILER.log]] [--artifact BINARY [--source tl_kernel.asc]] --out CAPTURE
  tir PRIMFUNC.json --inputs LAUNCH.json [--block N] [--generated tl_kernel.asc]
      [--origin LABEL] [--revision SHA] [--activity PIPES.json] --out REPORT.json|REPORT.html
  extract KERNEL.py --generated tl_kernel.asc [--params name=integer,...] [--active]
      [--origin LABEL] [--revision SHA] [--instr INSTRUCTIONS.json]
      [--activity PIPES.json | --activity trace.json --info OpBasicInfo.csv [--log LOG] [--artifact BINARY]] --out REPORT.json|REPORT.html
  flow MAP.json [--source KERNEL.py] [--instr INSTRUCTIONS.json] [--activity PIPES.json] --out REPORT.json
  counters kernel_details.csv --profiler-info profiler_info.json --kernel NAME [--origin LABEL]
      [--rows 2,4 | --trace trace_view.json --marker NAME [--skip N]] [--model PATH] --out REPORT.html|REPORT.json
  review OPERATOR.json|HTML [--baseline OPERATOR.json|HTML] [--performance] [--model PATH] [--out REVIEW.html|FINDINGS.json]
  brief REPORT.json|REPORT.html [--out BRIEF.md]
  check TRACE
  inspect TRACE
  export schedule_info.json --meta PLAN.json --out TRACE
  compare TRACE_A TRACE_B --vary VARIABLE --out PAIR
  example --out TRACE
`;

function readBytes(file) {
  if (statSync(file).size > limit) throw Error("F01 · File exceeds 64 MiB.");
  return readFileSync(file);
}
function read(file) {
  return decode(readBytes(file));
}
function python(script, payload) {
  const result = spawnSync(
    process.platform === "win32" ? "python" : "python3",
    ["-I", "-B", fileURLToPath(new URL(script, import.meta.url))],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 2 ** 20,
      input: JSON.stringify(payload),
    },
  );
  if (result.status !== 0)
    throw Error("F07 · " + (result.error?.message || result.stderr.trim() || "Python extraction failed."));

  return JSON.parse(result.stdout);
}
function tir(path, options) {
  if (
    !options.inputs ||
    options.source ||
    options.instr ||
    options.params !== undefined ||
    options.active ||
    !/^\d+$/.test(options.block ?? "0")
  )
    throw Error(help);
  const graph = readBytes(path),
    inputs = readBytes(options.inputs),
    code = options.generated ? readBytes(options.generated) : undefined;
  if (
    graph.length > 16 * 2 ** 20 ||
    inputs.length > 2 ** 20 ||
    (code && (!code.length || code.length > 8 * 2 ** 20))
  )
    throw Error("T01 · Limit TIR to 16 MiB, inputs to 1 MiB and generated code to 8 MiB.");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const result = python("tir.py", {
    graph: decoder.decode(graph),
    inputs: decoder.decode(inputs),
    generated: code ? decoder.decode(code) : undefined,
    block: Number(options.block ?? 0),
  });
  return {
    ...result,
    format: "kernel-pipeline/tir-0.1",
    origin: options.origin ?? "TileLang · TIR",
    file: basename(path),
    ...(options.revision !== undefined ? { revision: options.revision } : {}),
    sha256: digest(graph),
    inputs: digest(inputs),
    ...(code ? { generated: digest(code) } : {}),
  };
}
function describeTir(f) {
  const m = analyzeTir(f);
  console.log(f.name + " · block " + f.block + " of " + f.blocks + " · 1 Cube + " + f.sids + " Vector");
  console.log(
    f.steps.length +
      " steps · " +
      f.steps.filter((s) => s.kind === "gemm").length +
      " GEMMs · " +
      f.steps.filter((s) => s.bridge).length +
      " handoffs · " +
      m.local.length +
      " buffers · " +
      m.slots +
      " logical slots",
  );
  console.log(
    "GM read " +
      m.read +
      " B · write " +
      m.write +
      " B · AIV read overlap " +
      m.overlap +
      " B · " +
      m.repeated.size +
      " repeated slices",
  );
  console.log(
    f.sites.length +
      " static sync sites · " +
      (f.activity ? f.activity.records.length + " device records" : "no device timing"),
  );
}
const digest = (b) => createHash("sha256").update(b).digest("hex");
function extract(path, options) {
  if (!options.generated || options.source) throw Error(help);
  const bytes = readBytes(path),
    generated = readBytes(options.generated);
  if (bytes.length > 2 ** 20 || generated.length > 8 * 2 ** 20)
    throw Error("F07 · Limit Python to 1 MiB and generated code to 8 MiB.");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const result = python("extract.py", {
    source: decoder.decode(bytes),
    generated: decoder.decode(generated),
    params: options.params ?? "",
    active: !!options.active,
  });
  return {
    ...result,
    format: "kernel-pipeline/flow-0.1",
    origin: options.origin ?? "TileLang · Ascend C",
    ...(options.revision !== undefined ? { revision: options.revision } : {}),
    file: basename(path),
    sha256: digest(bytes),
    generated: digest(generated),
  };
}

function report(trace, baseline, state) {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const anchor = '<script id="data" type="application/json">';
  const start = html.indexOf(anchor) + anchor.length;
  const end = html.indexOf("</script>", start);
  if (start < anchor.length || end < 0 || !html.includes(trace.format))
    throw Error("Build the offline viewer with npm run build.");
  return (
    html.slice(0, start) +
    JSON.stringify({ trace, baseline, state }).replaceAll("<", "\\u003c") +
    html.slice(end)
  );
}
function writeNew(target, bytes) {
  if (bytes.length > limit) throw Error("F01 · Result exceeds 64 MiB.");
  const temp = target + "." + randomUUID() + ".tmp";
  writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
  try {
    linkSync(temp, target);
  } finally {
    unlinkSync(temp);
  }
}
function save(target, trace, baseline, state) {
  if (!target) throw Error("Specify --out.");
  const html = (isFlow(trace) || isTir(trace) || isCounters(trace)) && /\.html?$/i.test(target);
  const bytes = Buffer.from(html ? report(trace, baseline, state) : JSON.stringify(trace) + "\n");
  writeNew(target, bytes);
  console.log(
    html
      ? "Offline report saved."
      : trace.format === "kernel-pipeline/review-0.1"
        ? "Findings saved."
        : "Trace saved.",
  );
}
function example() {
  const trace = read(new URL("../examples/input-slots.json", import.meta.url));
  const timings = [
    ["load", 0, 12, "MTE2"],
    ["compute", 12, 36, "Vector"],
    ["store", 36, 42, "MTE3"],
  ];
  for (const r of trace.runs) {
    r.events = [];
    r.edges = [];
    const inputs = Number(r.conditions.setting);
    for (let i = 0; i < trace.workload.iterations; i++) {
      const start = i * r.loopII;
      for (const [step, a, b, pipe] of timings) {
        const e = {
          id: step + "-" + i,
          core: "aiv0",
          pipe,
          step,
          iteration: i,
          begin: start + a,
          end: start + b,
        };
        if (step === "load") e.slot = "in" + (i % inputs);
        if (step === "store") e.slot = "out" + (i % 2);
        e.record = "s" + r.events.length;
        r.events.push(e);
      }
      function edge(a, b, d = 0) {
        if (i >= d)
          r.edges.push({
            from: a + "-" + (i - d),
            to: b + "-" + i,
            kind: d ? "reuse" : "ready",
            basis: "declared",
          });
      }
      edge("load", "compute");
      edge("compute", "store");
      edge("compute", "load", inputs);
      edge("store", "compute", 2);
    }
  }
  return trace;
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string" },
      "profiler-info": { type: "string" },
      kernel: { type: "string" },
      rows: { type: "string" },
      trace: { type: "string" },
      marker: { type: "string" },
      skip: { type: "string" },
      performance: { type: "boolean" },
      model: { type: "string" },
      baseline: { type: "string" },
      generated: { type: "string" },
      inputs: { type: "string" },
      block: { type: "string" },
      params: { type: "string" },
      active: { type: "boolean" },
      origin: { type: "string" },
      revision: { type: "string" },
      instr: { type: "string" },
      activity: { type: "string" },
      info: { type: "string" },
      log: { type: "string" },
      artifact: { type: "string" },
      source: { type: "string" },
      meta: { type: "string" },
      vary: { type: "string" },
      help: { type: "boolean" },
    },
  });
  const [cmd, a, b] = positionals;
  if (!cmd || values.help) {
    console.log(help);
    return;
  }
  const arity = new Map([
    ["example", 1],
    ["flow", 2],
    ["tir", 2],
    ["extract", 2],
    ["pipe", 2],
    ["instr", 2],
    ["check", 2],
    ["inspect", 2],
    ["review", 2],
    ["brief", 2],
    ["counters", 2],
    ["export", 2],
    ["compare", 3],
  ]);
  if (arity.get(cmd) !== positionals.length) throw Error(help);
  if (cmd === "brief") {
    if (
      Object.keys(values).some((key) => key !== "out") ||
      (values.out !== undefined && !/\.md$/i.test(values.out))
    )
      throw Error(help);
    const { trace, state, baseline, batch } = readReport(readBytes(a), a);
    const brief = agentBrief(trace, state, baseline, batch);
    if (values.out) writeNew(values.out, Buffer.from(brief));
    else process.stdout.write(brief);
    return;
  }
  if (cmd !== "review" && (values.baseline !== undefined || values.performance !== undefined))
    throw Error(help);
  if (cmd !== "review" && cmd !== "counters" && values.model !== undefined) throw Error(help);
  if (cmd === "counters") {
    const opts = ["profiler-info", "kernel", "rows", "trace", "marker", "skip", "origin", "out", "model"];
    if (
      Object.keys(values).some((k) => !opts.includes(k)) ||
      !values.kernel ||
      !values["profiler-info"] ||
      !values.out ||
      !/\.(?:json|html?)$/i.test(values.out)
    )
      throw Error(help);
    const marked = values.trace !== undefined;
    if (
      marked !== (values.marker !== undefined) ||
      (marked && values.rows !== undefined) ||
      (!marked && values.skip !== undefined)
    )
      throw Error(help);
    const source = await collectCounters(readBytes(a), readBytes(values["profiler-info"]));
    const file = marked
      ? await source.marked(
          values.kernel,
          readBytes(values.trace),
          values.marker,
          Number(values.skip ?? 0),
          values.origin,
        )
      : source.select(values.kernel, values.rows?.split(",").map(Number), values.origin);
    const stats = summarizeCounters(file);
    console.log(file.name + " · " + file.calls.length + " calls · median " + stats.durationPs / 1e6 + " µs");
    for (const s of stats.measures)
      console.log(s.label + " · " + (s.median * 100).toFixed(2) + "% · " + s.count + " calls");
    for (const s of stats.leaders) console.log(s.label + " · highest complete median");
    console.log("P95 " + stats.p95Ps / 1e6 + " µs · longest call at CSV row " + stats.maxRow);
    if (stats.tail.thresholdPs !== undefined)
      console.log(stats.tail.slowRows.length + " calls above " + stats.tail.thresholdPs / 1e6 + " µs");
    if (values.model !== undefined) {
      const rates = read(values.model);
      const result = roofline(launchWork, rates, stats.durationPs);
      if (!result.plot || !/\.html?$/i.test(values.out))
        throw Error("Supply per-launch work and GM bytes with an HTML output.");
      console.log(
        result.counted +
          " · " +
          result.plot.achieved.toFixed(3) +
          " TFLOP/s vs " +
          result.plot.ceiling.toFixed(3) +
          " TFLOP/s modeled · " +
          (result.illustrative ? "illustrative limits" : "user limits") +
          (result.plot.above ? " · check scope" : ""),
      );
      save(values.out, file, undefined, { view: "Roofline", rates });
      return;
    }
    save(values.out, file);
    return;
  }
  if (["profiler-info", "kernel", "rows", "trace", "marker", "skip"].some((k) => values[k] !== undefined))
    throw Error(help);
  if (cmd === "review") {
    if (Object.keys(values).some((key) => !["out", "baseline", "performance", "model"].includes(key)))
      throw Error(help);
    const input = readOperator(readBytes(a), a);
    if (!isTir(input) && !isFlow(input)) throw Error("Choose a TIR report or an operator flow map.");
    const r = reviewInput(input);
    const work = operatorWork(input, r.input + r.output),
      rates = values.model === undefined ? exampleRates : read(values.model);
    const model = roofline(work, rates);
    const shares = timelineShares(input.activity);
    const performance = { work, rates, model, shares };
    if (model.plot)
      console.log(
        model.counted +
          " · " +
          model.plot.intensity.toFixed(3) +
          " FLOP/B · " +
          model.plot.ceiling.toFixed(3) +
          " TFLOP/s ceiling · " +
          model.plot.limiting.join(" + ") +
          " · " +
          (model.illustrative ? "illustrative limits" : "user limits"),
      );
    if (model.plot?.crossover)
      console.log(
        (model.plot.crossover.reduction * 100).toFixed(2) +
          "% less " +
          model.plot.limiting[0] +
          " demand to tie " +
          model.plot.crossover.resource +
          " in this model",
      );
    if (shares.length) console.log(shares.length + " sampled subcores · recorded intervals only");
    const baseline =
      values.baseline !== undefined ? readOperator(readBytes(values.baseline), values.baseline) : undefined;
    const comparison = baseline !== undefined ? compareReview(input, r, baseline) : undefined;
    if (comparison) {
      console.log("Baseline → Current · " + comparison.from + " → " + comparison.to);
      for (const row of comparison.metrics)
        console.log(row.name + " · " + row.baseline + " → " + row.current + " " + row.unit);
    }
    console.log(r.name + " · " + r.scope + " · " + r.evidence);
    console.log(
      "GM " +
        r.input +
        " B in / " +
        r.output +
        " B out · UB " +
        r.ub.peak +
        " B live / " +
        r.ub.allocated +
        " B declared · " +
        r.base.slots +
        " logical slots",
    );
    for (const c of r.checks) {
      console.log(findingLabels[c.group] + " · " + c.title + " · " + c.metric);
      console.log("  " + c.detail + " " + c.note);
    }
    if (r.trials.length)
      console.log(
        r.trials.length +
          " buffer trials · " +
          r.trials.filter((t) => t.end < r.base.slots).length +
          " shorter unit-cost plans",
      );
    if (values.out) {
      if (!/\.(?:json|html?)$/i.test(values.out)) throw Error(help);
      save(
        values.out,
        /\.json$/i.test(values.out)
          ? { format: "kernel-pipeline/review-0.1", source: input.sha256, comparison, performance, ...r }
          : input,
        baseline,
        values.performance || values.model !== undefined ? { view: "Performance", rates } : undefined,
      );
    }
    return;
  }
  function describeFlow(value) {
    const m = analyze(value);
    console.log(
      m.f.name +
        " · " +
        m.f.rows +
        (m.f.extraction ? " iterations per block · " : " rows per task · ") +
        m.buffers.size +
        " buffers · " +
        m.ops.length +
        " operations",
    );
    console.log(
      (m.f.extraction ? "Requested bytes per block · MTE2 " : "Requested bytes per task · MTE2 ") +
        m.input +
        " · MTE3 " +
        m.output +
        " · shared reads saved per group " +
        m.saved,
    );
    console.log(
      "Static UB peak " +
        m.peak +
        " bytes · repeated input regions " +
        (m.repeated.map(([k]) => k).join(", ") || "none"),
    );
    for (const f of [m.f.capture, m.f.activity])
      if (f)
        console.log(
          kindOf(f) + " · " + f.records.length + " records · " + (f.loss ? "partial" : "unknown") + " coverage",
        );
  }
  if (cmd !== "tir" && (values.inputs !== undefined || values.block !== undefined)) throw Error(help);
  if (
    cmd !== "tir" &&
    cmd !== "extract" &&
    [values.generated, values.params, values.active, values.origin, values.revision].some(
      (v) => v !== undefined,
    )
  )
    throw Error(help);
  if (cmd === "flow" || cmd === "extract" || cmd === "tir") {
    const raw = cmd !== "flow" && values.activity && values.info;
    if (!raw && (values.info || values.log || values.artifact)) throw Error(help);
    const f = cmd === "tir" ? tir(a, values) : cmd === "extract" ? extract(a, values) : read(a);
    if (cmd !== "tir" && !isFlow(f)) throw Error("F06 · Choose a flow manifest.");
    if (values.source && createHash("sha256").update(readBytes(values.source)).digest("hex") !== f.sha256)
      throw Error("F06 · Source SHA-256 differs from the manifest.");
    if (values.instr) f.capture = read(values.instr);
    if (raw) {
      const info = readBytes(values.info);
      f.activity = await readInput(readBytes(values.activity), {
        info,
        requireRaw: true,
        log: values.log ? readBytes(values.log) : undefined,
        artifactSha256: values.artifact
          ? createHash("sha256").update(readBytes(values.artifact)).digest("hex")
          : undefined,
      });
      const [header, row] = info
        .toString("utf8")
        .trim()
        .split(/\r?\n/)
        .map((s) => s.split(",").map((x) => x.trim()));
      const dim = header.indexOf("Block Dim");
      if (dim >= 0 && Number(row[dim]) !== (isTir(f) ? f.blocks : f.tasks))
        throw Error("F07 · Block count differs from the device launch.");
    } else if (values.activity) f.activity = read(values.activity);
    if (isTir(f)) {
      describeTir(f);
      save(values.out, f);
      return;
    }
    describeFlow(f);
    if (f.extraction) {
      console.log(
        "Extracted " +
          f.steps.length +
          " steps · " +
          f.buffers.reduce((n, b) => n + (b.slots ?? 1), 0) +
          " UB slots · " +
          f.guards.length +
          " waits",
      );
      for (const c of f.extraction.conditions) console.log("Assumed active · " + c);
    }
    save(values.out, f);
    return;
  }
  if (values.instr || values.activity) throw Error(help);
  let input;
  if (values.source && (cmd !== "instr" || !values.artifact))
    throw Error("Use --source with instr and --artifact.");
  const convert = cmd === "pipe" || cmd === "instr";
  if ((values.info || values.log || values.artifact) && !convert && cmd !== "inspect" && cmd !== "check")
    throw Error(help);
  if (convert || cmd === "inspect" || cmd === "check") {
    input = await readInput(readBytes(a), {
      requireRaw: convert,
      generated: values.source ? readBytes(values.source) : undefined,
      log: values.log ? readBytes(values.log) : undefined,
      info: values.info ? readBytes(values.info) : undefined,
      artifactSha256: values.artifact
        ? createHash("sha256").update(readBytes(values.artifact)).digest("hex")
        : undefined,
    });
    if (isCounters(input) && !convert) {
      const summary = summarizeCounters(input);
      console.log(
        input.name + " · " + input.calls.length + " calls · " + summary.durationPs / 1e6 + " µs median",
      );
      for (const row of summary.measures) console.log(row.label + " · " + (row.median * 100).toFixed(2) + "%");
      return;
    }
    if (isTir(input)) {
      describeTir(input);
      if (cmd === "check" && input.activity) process.exitCode = 3;
      return;
    }
    if (isFlow(input)) {
      describeFlow(input);
      if (cmd === "check" && (input.capture || input.activity)) process.exitCode = 3;
      return;
    }
    if (isCapture(input)) {
      const file = parsePipe(input);
      if (convert && isInstruction(file) !== (cmd === "instr"))
        throw Error(
          "Detected " + kindOf(file) + ". Use " + (isInstruction(file) ? "instr" : "pipe") + " for this input.",
        );
      const {
        runs: [r],
      } = projectPipe(file);
      const cores = new Map();
      for (const e of r.events) {
        if (!cores.has(e.core)) cores.set(e.core, []);
        cores.get(e.core).push(e);
      }
      console.log(
        kindOf(file) +
          " v1 · " +
          file.records.length +
          " records · " +
          cores.size +
          (cores.size === 1 ? " subcore · " : " subcores · ") +
          r.coverage.state +
          " coverage · ps",
      );
      console.log("trace SHA-256 " + file.sourceSha256);
      if (file.loss) console.error("Q01 · Data loss reported by profiler.");
      if (file.extras) console.log(file.extras + " auxiliary warp entries excluded.");
      if (isInstruction(file))
        console.log(file.records.filter((r) => r.line).length + " instruction records with generated lines.");
      if (convert) save(values.out, file);
      else if (cmd === "check") {
        if (!file.loss) console.error("Q01 · No proof of complete device coverage.");
        process.exitCode = 3;
      } else
        for (const [core, events] of cores) {
          const active = events.filter((e) => e.pipe !== "MARK");
          const { metrics } = measure(r, active, r.clock.window);
          console.log(core, events.length, "records", JSON.stringify(metrics));
        }
      return;
    }
  }
  if (cmd === "example") input = example();
  else if (cmd === "export") {
    if (!values.meta) throw Error("Provide --meta PLAN.json.");
    input = expand(read(a), read(values.meta));
  } else if (cmd === "compare") {
    input = pair(validate(read(a)).trace, validate(read(b)).trace);
    if (values.vary !== input.workload.variable) throw Error("Q03 · --vary must match workload.variable.");
  }
  const { trace, indexes } = validate(input);
  const problems = indexes.flatMap((idx) => idx.issues);
  for (const { run, cores } of indexes) {
    if (run.coverage.state !== "complete") problems.push("Q01 · " + run.id + " coverage " + run.coverage.state);
    const { clock, conditions: c } = run;
    console.log(
      [
        trace.workload.kernel,
        run.id,
        run.evidence,
        run.grain,
        c.launch,
        c.coreGroup,
        clock.unit,
        clock.domain,
        run.events.length + " events",
        run.edges.length + " edges",
        run.coverage.state,
      ].join(" · "),
    );
    for (const w of run.coverage.warnings) console.log(w);
    if (cmd === "inspect")
      for (const [core, events] of cores)
        console.log(core, JSON.stringify(measure(run, events, clock.window).metrics));
  }
  if (indexes.length === 2) {
    const [left, right] = indexes;
    const diff = differences(left.run, right.run);
    if (![...left.cores.keys()].some((k) => right.cores.has(k))) diff.push("core");
    if (diff.length) problems.push("Q03 · Not comparable: " + diff.join(", "));
  }
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 3;
  } else if (["compare", "export", "example"].includes(cmd)) save(values.out, trace);
}
try {
  await main();
} catch (err) {
  if (err.syscall) {
    process.exitCode = 4;
    console.error(
      err.code === "EEXIST" ? "Output already exists. Choose another file." : "File error · " + err.code,
    );
  } else {
    process.exitCode = err.message.startsWith("Q03") ? 3 : 2;
    console.error(err.message);
  }
}
