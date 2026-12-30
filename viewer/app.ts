import { collectCounters, isCounters, markerOptions } from "../collector/counters.ts";
import { CounterPanel, type CounterState } from "./performance-pane.ts";
import { pipelineProfile } from "./pipeline.ts";
import { pipelinePane } from "./pipeline-pane.ts";
import comparisonSample from "../examples/input-slots.json" with { type: "json" };
import { FlowPanel, type FlowState } from "./operator.ts";
import { MixedPanel, type MixedState } from "./mixed.ts";
import { isTir, mapping } from "./tir.ts";
import { inspectPython } from "../collector/python.ts";
import { inputModules, withInputContext } from "../collector/input-context.ts";
import { sourceForm } from "./source-form.ts";
import {
  analyzeDraft,
  restoreDraft,
  snapshot,
  type SourceDraft,
  type SourcePicker,
} from "./source-session.ts";
import type { Batch } from "../collector/shapes.ts";
import { ShapeView } from "./shape-pane.ts";
import { restoreBatch, saveBatch, summarizeBatch } from "./shape-batch.ts";
let sourceDraft: SourceDraft | undefined;
import { isFlow } from "./flow.ts";
import { agentBrief } from "./brief.ts";
import { review } from "./review.ts";
import { readOperator, readReport } from "./review-compare.ts";
declare const __DEMO__: unknown;
const sampleFlow = __DEMO__;
let flow: FlowPanel | MixedPanel | CounterPanel | undefined;
import {
  addTo,
  indexRun,
  limit,
  pair,
  parseTrace,
  validate,
  type Trace,
  type Span,
  type RunIndex,
  type Task,
} from "./trace.ts";
import {
  differences,
  inWindow,
  internalGaps,
  measure,
  union,
  uniqueMatch,
  type Measures,
} from "./analysis.ts";
import { expand, type PlanMeta } from "../collector/schedule.ts";
import {
  readInput,
  isCapture,
  kindOf,
  isInstruction,
  ns,
  toPs,
  parsePipe,
  sha256,
  projectPipe,
  type PipeCapture,
} from "../collector/pipe.ts";
import { maxSource, sourceLines, generatedLines } from "./source.ts";
let capture: PipeCapture | undefined;
let localSource: File | undefined;
const clock = (n: number) => (capture ? ns(n) : String(n));

const $ = (id: string) => document.getElementById(id)!;
const source = $("data").textContent!;
const policy = document.querySelector('meta[http-equiv="Content-Security-Policy"]')!.outerHTML;
const shell = document.documentElement.outerHTML.replace(policy, () =>
  policy.replace(/connect-src [^;]+;\s*/, ""),
);
const dialog = document.querySelector("dialog")!;
const small = () => innerWidth < 620;
const tiny = () => innerWidth < 370;
const units = (i: number) => (indexes[i].run.clock.unit === "cycle" ? "cycles" : "ns");
const title = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const role = (step: string) => (["load", "compute", "store"].includes(step) ? step : "other");
const interval = ([a, b]: Span) => "[" + clock(a) + ", " + clock(b) + ")";
const eventLabel = (t: Task) =>
  t.opcode ?? title(t.step) + (t.iteration === undefined ? "" : " " + (t.iteration + 1));
const detail = (t: Task) =>
  t.id + " · " + eventLabel(t) + " · " + t.core + "/" + t.pipe + " · " + interval([t.begin, t.end]);
const names = { gap: "Compute gaps", overlap: "Load overlap" };

const letter = (i: number) => (i ? "B" : "A");
const origins = {
  synthetic: "Synthetic data",
  device: "Device trace",
  simulation: "Simulation",
  model: "Schedule model",
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string | number) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = String(text);
  return e;
}
function button(text: string, fn: () => void, cls = "", selected?: boolean) {
  const b = el("button", cls, text);
  b.type = "button";
  b.onclick = fn;
  if (selected !== undefined) b.setAttribute("aria-pressed", String(selected));
  return b;
}
function label(node: HTMLElement, name: string) {
  node.title = name;
  node.setAttribute("aria-label", name);
  return node;
}
function group(cls: string, ...nodes: Node[]) {
  const g = el("div", cls);
  g.append(...nodes);
  return g;
}
let addAfter: ReturnType<typeof sourceForm>;
function modal(name: string) {
  addAfter = undefined;
  $("modal-title").textContent = name;
  $("content").replaceChildren();
  if (!dialog.open) dialog.showModal();
  return $("content");
}
$("close").onclick = () => dialog.close();
function warn(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  $("notice").replaceChildren(
    msg + " ",
    button(
      "Dismiss",
      () => {
        $("notice").hidden = true;
      },
      "link",
    ),
  );
  $("notice").hidden = false;
}
function listing(obj: Record<string, unknown>) {
  const dl = el("dl");
  for (const [name, v] of Object.entries(obj)) {
    if (v !== undefined) dl.append(el("dt", "", name), el("dd", "", String(v)));
  }
  return dl;
}
function input(name: string, value = "", type = "text") {
  const l = el("label", "", name),
    field = el("input");
  field.type = type;
  field.value = value;
  field.required = true;
  l.append(field);
  return { l, field };
}

interface Selection {
  expanded?: boolean;
  run: number;
  id: string;
  cores: string[];
  windows: Span[];
  mode: "gap" | "overlap";
}
let expanded = false;
type Session = { workload: Partial<Trace["workload"]> & { kernel: string }; runs: Trace["runs"] };
let trace: Session, indexes: RunIndex[], state: Selection, stats: Measures[], reasons: string[];
let viewport: ReturnType<typeof indexWindow>[];
let task: Task | undefined,
  twin: Task | undefined,
  rows: Task[] = [];
const current = () => indexes[state.run];
const events = (i: number) => indexes[i].cores.get(state.cores[i])!;
function shapeView(batch?: Batch): ShapeView | undefined {
  if (!batch) return;
  const view: ShapeView = new ShapeView(batch, (index) => {
    const row = batch.rows[index];
    if (!(flow instanceof MixedPanel) || flow.batch !== view || !("after" in row)) return;
    if (batch.index === index) return;
    const { compareZoom, compareCritical } = flow.state;
    batch.index = index;
    install(row.after, undefined, row.before, {
      batch: view,
      draft: sourceDraft,
      timing: flow.state.timing,
      compareZoom,
      compareCritical,
    });
    const caption = $("operator").querySelector(".batch-caption");
    if (caption && caption.getBoundingClientRect().bottom > innerHeight * 0.68)
      caption.scrollIntoView({ block: "start" });
  });
  return view;
}
function install(
  raw: unknown,
  saved?: Selection | FlowState | Partial<MixedState> | CounterState,
  baseline?: unknown,
  options?: {
    timing?: MixedState["timing"];
    batch?: ShapeView;
    draft?: SourceDraft;
    compareZoom?: number;
    compareCritical?: boolean;
  },
) {
  if (isFlow(raw) || isTir(raw) || isCounters(raw)) {
    const panel = isCounters(raw)
      ? new CounterPanel($("operator"), raw, saved as CounterState | undefined)
      : isTir(raw)
        ? new MixedPanel($("operator"), raw, saved as MixedState | undefined)
        : new FlowPanel($("operator"), raw, saved as FlowState | undefined);
    if (panel instanceof MixedPanel) {
      if (options?.timing) panel.state.timing = options.timing;
      panel.batch = options?.batch;
      if (options?.compareZoom) panel.state.compareZoom = options.compareZoom;
      if (options?.compareCritical) panel.state.compareCritical = true;
    }
    if (baseline !== undefined && !(panel instanceof CounterPanel))
      panel.baseline.set(
        panel.model.f,
        (panel.report = review(panel.model, panel instanceof MixedPanel ? panel.state.timing : undefined)),
        baseline,
      );
    if (panel instanceof MixedPanel && panel.comparable() && !saved) panel.state.view = "Compare";
    if (flow?.model.f !== raw || options?.draft) sourceDraft = options?.draft;
    flow = panel;
    profileCache = undefined;
    $("quality").replaceChildren();
    document.body.classList.remove("loss", "capture", "instructions");
    document.body.classList.add("operator-view");
    localSource = undefined;
    capture = undefined;
    $("notice").hidden = true;
    const f = panel.model.f;
    document.title = f.name + " · Operator analysis · KernelTempo";
    $("heading").textContent = "Operator analysis";
    $("kernel").replaceChildren(el("strong", "", f.name), el("span", "shape", f.origin));
    $("kernel").title = f.origin + (!isCounters(f) && f.revision ? " · " + f.revision : "");
    $("info").textContent = isCounters(f)
      ? "Pipe counters"
      : isTir(f)
        ? f.source
          ? "Source plan"
          : f.activity
            ? "TIR + device"
            : "Mixed TIR"
        : f.capture || f.activity
          ? "Map + device"
          : f.extraction
            ? "Extracted map"
            : "Static map";
    $("info").title = "Source and coverage";
    $("example").textContent = sourceDraft ? "Edit inputs" : "Timeline demo";
    $("example").classList.toggle("editable", !!sourceDraft);
    panel.draw();
    picker.onReport?.();
    return;
  }
  const file = isCapture(raw) ? parsePipe(raw) : undefined;
  const t: Session = file ? projectPipe(file) : parseTrace(raw);
  const valid: RunIndex[] = [],
    skipped: string[] = [];
  for (const r of t.runs) {
    try {
      const x = indexRun(r, t.workload.iterations ?? 0);
      if (
        x.cores.size > 1024 ||
        [...x.cores.values()].some((list) => new Set(list.map((e) => e.pipe)).size > 128)
      )
        throw Error("F01 · Limit the export to 1,024 cores and 128 lanes per core.");
      valid.push(x);
    } catch (e) {
      skipped.push((e as Error).message);
    }
  }
  if (!valid.length) throw Error(skipped.join(" "));
  flow = undefined;
  sourceDraft = undefined;
  $("operator").replaceChildren();
  document.body.classList.remove("operator-view");
  $("example").textContent = "Source demo";
  $("example").classList.remove("editable");
  if (capture !== file) localSource = undefined;
  capture = file;
  document.body.classList.toggle("capture", !!capture);
  document.body.classList.toggle("instructions", isInstruction(file));
  document.body.classList.toggle("loss", !!file?.loss);
  expanded = !!(saved && "expanded" in saved && saved.expanded);
  trace = { ...t, runs: valid.map((v) => v.run) };
  indexes = valid;
  const first = [...indexes[0].cores.keys()].find((c) => indexes.every((x) => x.cores.has(c)));
  state = (saved as Selection | undefined) ?? {
    run: indexes.length - 1,
    id: "",
    mode: "gap",
    cores: indexes.map((x) => first ?? x.run.events[0].core),
    windows: indexes.map((x) => x.run.clock.window),
  };
  $("notice").hidden = true;
  if (skipped.length) warn("Invalid run skipped. " + skipped.join(" "));
  calculate();
  if (!saved)
    state.id =
      stats[state.run].visible.find(
        (e) => (isInstruction(capture) || e.iteration === 1) && e.step === "compute",
      )?.id ?? "";
  render();
  picker.onReport?.();
}
function indexWindow(m: Measures, i: number) {
  const iterations = new Map<number | undefined, Task[]>();
  const pipes = new Map<string, Task[]>();
  const compute = new Map<number, Task[]>();
  for (const e of events(i)) {
    if (!pipes.has(e.pipe)) pipes.set(e.pipe, []);
    if (e.step === "compute" && e.iteration !== undefined) addTo(compute, e.iteration, e);
  }
  const kinds = new Set<string>();
  for (const e of m.visible) {
    addTo(iterations, e.iteration, e);
    pipes.get(e.pipe)!.push(e);
    kinds.add(role(e.step));
  }
  const numbers = [...iterations.keys()].filter((n): n is number => n !== undefined).sort((a, b) => a - b);
  return { iterations, pipes, kinds, compute, numbers };
}
function calculate() {
  stats = indexes.map(({ run }, i) => measure(run, events(i), state.windows[i]));
  viewport = stats.map(indexWindow);
  reasons = indexes.length === 2 ? differences(indexes[0].run, indexes[1].run, ...state.windows) : [];
  if (indexes.length === 2 && state.cores[0] !== state.cores[1]) reasons.push("core");
}
function active(i: number) {
  state.run = i;
  const selected = indexes[i].byId.get(state.id);
  const e =
    selected && selected.core === state.cores[i] && inWindow(selected, state.windows[i])
      ? selected
      : stats[i].visible[0];
  task = e;
  state.id = e?.id ?? "";
  rows = e ? viewport[i].iterations.get(e.iteration)! : [];
  twin = undefined;
  if (e && indexes.length === 2 && uniqueMatch(e, rows))
    twin = uniqueMatch(e, viewport[1 - i].iterations.get(e.iteration) ?? []);
}
function select(i: number, e: Task) {
  if (dialog.open) dialog.close();
  state.run = i;
  const changedCore = state.cores[i] !== e.core;
  if (changedCore) setCore(i, e.core);
  if (!inWindow(e, state.windows[i])) {
    const w = indexes[i].run.clock.window;
    if (!inWindow(e, w)) {
      if (changedCore) {
        calculate();
        render();
      }
      return showRecord(i, e);
    }
    state.windows = indexes.map((x) => x.run.clock.window);
    calculate();
  } else if (changedCore) calculate();
  state.id = e.id;
  render();
}
function switchRun(i: number) {
  if (i === state.run || !indexes[i]) return;
  state.id = twin?.id ?? "";
  state.run = i;
  render();
}
function setCore(i: number, core: string) {
  state.cores[i] = core;
  if (indexes[1 - i]?.cores.has(core)) state.cores[1 - i] = core;
}
function mode(m: Selection["mode"]) {
  state.mode = m;
  render();
}
function steps() {
  return viewport[state.run].numbers;
}
function iteration(n: number) {
  const candidates = viewport[state.run].iterations.get(n) ?? [];
  const match = candidates.filter((t) => t.step === task?.step);
  if (candidates.length) select(state.run, match.length === 1 ? match[0] : candidates[0]);
}
function stepBy(delta: number) {
  if (task?.iteration === undefined) return;
  const ns = steps(),
    n = ns[ns.indexOf(task.iteration) + delta];
  if (n !== undefined) iteration(n);
}
let profileCache: { file: PipeCapture; start: number; end: number; pane: HTMLElement } | undefined;
function render() {
  const focus = document.activeElement as HTMLElement;
  const focusName = focus?.getAttribute("aria-label") ?? focus?.textContent;
  const parent = focus?.closest("section, footer");
  const i = state.run;
  active(i);
  const { kernel, shape = [], dtype = "", variable } = trace.workload;
  const pair = indexes.length === 2;
  const fullTitle = pair ? "Pipeline comparison" : "Pipeline timeline";
  document.title = fullTitle + " · " + kernel + " · KernelTempo";
  $("heading").textContent = small() ? "Pipelines" : fullTitle;
  const info = shape.join(" × ") + "   " + dtype;
  $("kernel").replaceChildren(
    el("strong", "", kernel),
    el("span", "shape", shape.join(" × ")),
    el("span", "shape", dtype === "float16" ? "FP16" : dtype),
  );
  if (capture)
    $("kernel").replaceChildren(
      el("strong", "", kernel),
      el("span", "shape", indexes[0].cores.size + (indexes[0].cores.size === 1 ? " subcore" : " subcores")),
    );
  $("kernel").title = kernel + " · " + info;
  const r = current().run;
  $("info").textContent =
    origins[r.evidence] + (r.coverage.state === "complete" ? "" : " · " + r.coverage.state);
  if (capture) $("info").textContent = "Device · " + kindOf(capture);
  $("info").title = "Run details · " + r.coverage.state + " coverage";
  const notes = indexes.flatMap(({ run, issues }, n) => {
    const note =
      run.coverage.state !== "complete"
        ? [
            "Q01 · " +
              letter(n) +
              " · " +
              run.coverage.state +
              " coverage. " +
              run.coverage.warnings.join(" ") +
              " Gaps unavailable.",
          ]
        : [];
    return note.concat(issues.map((s) => s + " Dependency links disabled."));
  });
  if (reasons.length) notes.push("Q03 · Deltas unavailable. Check " + reasons.join(", ") + ".");
  if (capture)
    notes.splice(
      0,
      notes.length,
      capture.loss
        ? "Partial capture · The profiler reported data loss. Counts and durations include recorded events only."
        : (isInstruction(capture) ? "Selected instructions" : "Sampled pipe activity") +
            " · Coverage unknown. Blank regions may contain unrecorded activity.",
    );
  $("quality").replaceChildren(...notes.map((x) => el("div", "warning", x)));
  if (capture) {
    const [start, end] = state.windows[0];
    if (profileCache?.file !== capture || profileCache.start !== start || profileCache.end !== end) {
      const p = pipelineProfile(capture, [start, end]);
      const pane = pipelinePane(
        isInstruction(capture)
          ? { instructions: p, activity: undefined }
          : { activity: p, instructions: undefined },
        (dest) => {
          state.id = dest.event ?? "";
          chooseCore(dest.core!);
          $("tools").scrollIntoView({ block: "nearest" });
        },
      );
      profileCache = { file: capture, start, end, pane };
    }
    $("quality").append(profileCache.pane);
  } else profileCache = undefined;
  if (capture) pipeControls();
  else controls();
  chart();
  if (capture) {
    pipeDetails();
    pipeSummary();
  } else {
    details();
    summary();
  }
  $("caption").textContent =
    origins[r.evidence] +
    "   ·   " +
    (pair && !small() ? "Variable " + variable + "   ·   " : "") +
    "pp = percentage points";
  document.querySelector(".keys")!.textContent = capture
    ? "← →   Subcore　　 ↑ ↓   Event　　 Z   Zoom　　 0   Reset"
    : "← →   Iteration　　 ↑ ↓   Task　　 A / B   Run";
  if (capture)
    $("caption").textContent = kindOf(capture) + " v1 · " + capture.records.length + " records · ns";
  $("status").textContent = task
    ? "Run " +
      letter(i) +
      ", " +
      detail(task) +
      ", " +
      units(i) +
      ". " +
      (capture ? kindOf(capture) : names[state.mode])
    : "No visible events.";
  if (parent && focusName && !focus.isConnected) {
    const next = [...parent.querySelectorAll<HTMLElement>("button,select")].find(
      (b) => (b.getAttribute("aria-label") ?? b.textContent) === focusName,
    );
    next?.focus({ preventScroll: true });
  }
}
function controls() {
  const tabs = group("tabs");
  for (const k of ["gap", "overlap"] as const)
    tabs.append(
      label(
        button(tiny() ? (k === "gap" ? "Gaps" : "Overlap") : names[k], () => mode(k), "", k === state.mode),
        names[k],
      ),
    );
  const ns = steps(),
    it = group("iter", el("span", "", "Iteration"));
  if (!ns.length) it.replaceChildren(el("span", "", "No iterations"));
  else if (ns.length <= 3)
    for (const n of ns)
      it.append(
        label(
          button(String(n + 1), () => iteration(n), "", task?.iteration === n),
          "Iteration " + (n + 1),
        ),
      );
  else {
    const jump = button(
      task?.iteration === undefined ? "Select" : String(task.iteration + 1),
      () => {
        const box = modal("Go to iteration"),
          { l, field } = input("Iteration number", String((task?.iteration ?? 0) + 1), "number");
        const error = el("p");
        box.append(
          l,
          error,
          group(
            "actions",
            button(
              "Go",
              () => {
                if (!ns.includes(+field.value - 1))
                  error.textContent = "No event in this iteration and window.";
                else iteration(+field.value - 1);
              },
              "primary",
            ),
          ),
        );
        field.select();
      },
      "choice",
    );
    it.append(
      label(
        button("‹", () => stepBy(-1)),
        "Previous iteration",
      ),
      jump,
      label(
        button("›", () => stepBy(1)),
        "Next iteration",
      ),
    );
  }
  const core = el("select");
  for (const name of current().cores.keys())
    core.add(new Option(name.match(/^aiv?c?\d+$/) ? name.toUpperCase() : name, name));
  core.value = state.cores[state.run];
  core.onchange = () => {
    setCore(state.run, core.value);
    calculate();
    render();
  };
  label(core, "Core");
  const edit = label(button("Window", windowDialog, "choice"), "Set observation window");
  $("tools").replaceChildren(el("h2", "", "Timeline"), tabs, group("toolbar", core, edit, it));
}

function sharedScale() {
  return !reasons.some((k) => k === "evidence" || k.startsWith("clock.") || k === "window");
}
function axis(i: number) {
  const [lo, hi] = state.windows[i];
  const scale = el("div", "scale");
  const maxTicks = Math.max(
    1,
    Math.floor(
      ($("timeline").clientWidth - (small() ? 78 : 206)) /
        Math.max(small() ? 45 : 73, String(hi).length * 9 + 13),
    ),
  );
  const max = Math.min(hi - lo, small() ? 5 : 10, maxTicks);
  const n =
    Array.from({ length: max }, (_, j) => max - j).find((n) => (hi - lo) % n === 0 && n >= max / 2) ?? max;
  for (let j = 0; j <= n; j++) {
    const value = lo + Math.round((hi - lo) * (j / n));
    const tick = el("span", "", clock(value));
    tick.style.left = ((value - lo) / (hi - lo)) * 100 + "%";
    if (j === n && String(hi).length > 3) tick.style.transform = "translate(-100%,-50%)";
    if (j === 0 && String(lo).length > 3) tick.style.transform = "translate(0,-50%)";
    scale.append(tick);
  }
  $("timeline").append(
    group(
      "axis",
      el("span", "unit", small() ? (units(i) === "ns" ? "ns" : "Cycles") : "Time (" + units(i) + ")"),
      scale,
    ),
  );
  return [...scale.querySelectorAll("span")].map((t) => t.style.left);
}
function zoomEvent() {
  if (!task) return;
  const [lo, hi] = current().run.clock.window;
  const pad = task.end - task.begin;
  state.windows[0] = [Math.max(lo, task.begin - pad), Math.min(hi, task.end + pad)];
  calculate();
  render();
}
function resetWindow() {
  state.windows = indexes.map((x) => x.run.clock.window);
  calculate();
  render();
}

function pipeControls() {
  const core = el("select");
  for (const name of current().cores.keys()) core.add(new Option(coreName(name), name));
  core.value = state.cores[0];
  core.onchange = () => chooseCore(core.value);
  const edit = label(button("Window", windowDialog, "choice"), "Set observation window");
  const toggle = button(
    small() ? "Overlap" : "MTE2 overlap",
    () => mode(state.mode === "gap" ? "overlap" : "gap"),
    "border",
    state.mode === "overlap",
  );
  const reset = button("Reset", resetWindow, "link");
  const bar = group("toolbar", label(core, "Subcore"), edit);
  if (state.windows[0].some((n, i) => n !== current().run.clock.window[i])) bar.append(reset);
  if (isInstruction(capture)) {
    const group = task?.site ? rows.filter((e) => e.site === task!.site) : [];
    const browseSite = button(
      "Same PC · " + group.length,
      () => browse(0, group, "Same PC · " + task!.opcode),
      "border",
    );
    browseSite.disabled = !group.length;
    $("tools").replaceChildren(el("h2", "", "Instructions"), browseSite, bar);
  } else $("tools").replaceChildren(el("h2", "", "Pipe activity"), toggle, bar);
}
function chooseCore(name: string) {
  state.cores[0] = name;
  calculate();
  render();
}
function coreName(name: string) {
  return name
    .replace(/^core(\d+)\./, "Core $1 · ")
    .replace("cubecore", "Cube")
    .replace("veccore", "Vector ");
}
function pipeRows() {
  const selected = state.cores[0],
    prefix = selected.split(".")[0] + ".";
  const cores = [...current().cores.keys()].filter((k) => k.startsWith(prefix)).sort();
  return cores.map((core) => {
    const all = current().cores.get(core)!;
    const win = state.windows[0];
    const view = measure(current().run, all, win);
    const rank = ["MTE2", "MTE1", "CUBE", "VECTOR", "FIXP", "MTE3", "SCALAR", "MARK"];
    const pipes = new Map<string, Task[]>();
    const kinds = new Set<string>();
    for (const pipe of rank) {
      if (!all.some((e) => e.pipe === pipe)) continue;
      const lane = view.visible.filter((e) => e.pipe === pipe);
      pipes.set(pipe, lane);
      lane.forEach((e) => kinds.add(role(e.step)));
    }
    return { i: 0, core, view, pipes, kinds };
  });
}
function pipeDetails() {
  const panel = $("details");
  const head = group("title", el("h2", "", "Events"), el("span", "", coreName(state.cores[0])));
  panel.replaceChildren(head);
  if (!task) {
    panel.append(el("p", "hint", "No records in this window."));
    return;
  }
  const e = task;
  head.append(
    label(
      button(e.record, () => showRecord(0, e), "link clip"),
      "Record " + e.record,
    ),
  );
  const instr = isInstruction(capture);
  const t = table([instr ? "Instruction" : "Pipe", "Start", "End", small() ? "ns" : "Duration (ns)"]);
  const start = Math.max(0, Math.min(rows.length - 6, rows.indexOf(e) - 2));
  for (const a of rows.slice(start, start + 6)) {
    const row = t.tBodies[0].insertRow();
    if (a === e) row.className = "selected";
    rowAction(row, a.opcode ?? a.pipe, () => select(0, a));
    if (a.opcode) row.cells[0].title = a.pipe + " · " + a.opcode + " · Site " + a.site;
    cell(row, ns(a.begin));
    cell(row, ns(a.end));
    cell(row, ns(a.end - a.begin));
  }
  if (instr) {
    const site = group(
      "hint site-id",
      el("strong", "", e.pipe + " · " + e.opcode),
      el("span", "", "PC site " + e.site),
    );
    if (e.location) site.append(button("tl_kernel.asc #" + e.location.line, () => showRecord(0, e), "link"));
    panel.append(site);
  }
  panel.append(
    t,
    group(
      "hint",
      button(
        "Browse " + rows.length + " events",
        () => browse(0, rows, instr ? "Instructions" : "Pipe activity"),
        "link",
      ),
      el("span", "", "   ·   "),
      button("Zoom to event", zoomEvent, "link"),
    ),
  );
}
function pipeSummary() {
  const panel = $("summary");
  const m = stats[0];
  panel.replaceChildren(
    group(
      "title",
      el("h2", "", "Observed activity"),
      button(interval(m.window) + " ns", windowDialog, "link clip"),
    ),
  );
  const t = table(["Pipe", "Events", "Active (ns)"]);
  let total = 0;
  for (const [name, items] of viewport[0].pipes) {
    if (name === "MARK" || !items.length) continue;
    const row = t.tBodies[0].insertRow();
    rowAction(row, name, () => browse(0, items, name));
    cell(row, items.length);
    total += items.length;
    const activity = measure(current().run, items, m.window).metrics.busy;
    cell(row, activity === null ? "–" : ns(activity));
  }
  const row = t.tBodies[0].insertRow();
  row.className = "metric";
  cell(row, "Any pipe");
  cell(row, total);
  cell(row, m.metrics.busy === null ? "–" : ns(m.metrics.busy));
  if (isInstruction(capture)) {
    const same = rows.filter((e) => e.opcode === task?.opcode);
    if (task && same.length) {
      const r = t.tBodies[0].insertRow();
      rowAction(r, task.opcode!, () => browse(0, same, "Same opcode · " + task!.opcode));
      cell(r, same.length);
      cell(r, ns(measure(current().run, same, m.window).metrics.busy!));
    }
    panel.append(
      t,
      el(
        "p",
        "hint",
        "Selected subcore only. Durations include synchronization instructions. PC sites are local to this capture.",
      ),
    );
    return;
  }
  const both = t.tBodies[0].insertRow();
  if (m.blocks.length) rowAction(both, "MTE2 overlap", () => intervals(0, "overlap"));
  else cell(both, "MTE2 overlap");
  cell(both, m.blocks.length || "–");
  cell(both, m.metrics.overlap === null ? "–" : ns(m.metrics.overlap));
  panel.append(
    t,
    el(
      "p",
      "hint",
      "Selected subcore only. Activity is the union of recorded intervals. Markers are excluded.",
    ),
  );
}

const histogram = new WeakMap<
  Task[],
  { lo: number; hi: number; bins: number; groups: Map<number, Task[]> }
>();
function groupedStarts(items: Task[], lo: number, hi: number, bins: number) {
  const prior = histogram.get(items);
  if (prior && prior.lo === lo && prior.hi === hi && prior.bins === bins) return prior.groups;
  const groups = new Map<number, Task[]>();
  for (const e of items)
    addTo(groups, Math.min(bins - 1, Math.floor((bins * Math.max(0, e.begin - lo)) / (hi - lo))), e);
  histogram.set(items, { lo, hi, bins, groups });
  return groups;
}
function chart() {
  const root = $("timeline");
  root.replaceChildren();
  let ticks: string[] = [];
  const kinds = new Set<string>();
  const lanes = capture
    ? pipeRows()
    : indexes.map((_, i) => ({
        i,
        core: state.cores[i],
        view: stats[i],
        pipes: viewport[i].pipes,
        kinds: viewport[i].kinds,
      }));
  lanes.forEach(({ i, core, view, pipes, kinds: rowKinds }, rowNo) => {
    const run = indexes[i].run;
    if (!rowNo || !sharedScale()) ticks = axis(i);
    const name = label(
      button("", () => switchRun(i), "label", state.run === i),
      "Run " + letter(i) + " · " + run.variant,
    );
    name.append(el("strong", "", letter(i)), el("span", "", run.variant));
    if (run.loopII) name.append(el("span", "extra", "II " + run.loopII));
    if (capture) {
      label(name, coreName(core));
      name.onclick = () => chooseCore(core);
      name.setAttribute("aria-pressed", String(core === state.cores[0]));
      const [n, sub] = coreName(core).split(" · ");
      name.replaceChildren(el("strong", "", sub), el("span", "", n));
    }
    const tracks = el("div", "tracks");
    const {
      visible,
      holes,
      blocks,
      window: [lo, hi],
    } = view;
    for (const kind of rowKinds) kinds.add(kind);
    const pct = (x: number) => (100 * x) / (hi - lo) + "%";
    const observedGaps =
      capture && state.mode === "gap"
        ? internalGaps(
            union(
              visible
                .filter((e) => e.step === "compute")
                .map((e) => [Math.max(lo, e.begin), Math.min(hi, e.end)]),
            ),
          )
        : holes;
    for (const [pipe, items] of pipes) {
      const p = el("span", "pipename clip", pipe);
      p.title = pipe;
      const lane = el("div", "lane");
      lane.style.backgroundImage = "none";
      for (const pos of ticks.slice(0, -1)) {
        const mark = el("i");
        mark.style.cssText = "position:absolute;inset-block:0;border-left:1px solid #e3e8ee;left:" + pos;
        lane.append(mark);
      }
      const gap = state.mode === "gap";
      const bands = gap ? observedGaps : blocks;
      if (items.some((e) => e.step === "compute" || (!gap && e.step === "load")) && bands.length < 1500) {
        for (const [a, b] of bands) {
          const band = el(
            "span",
            "band " + state.mode,
            gap && ((b - a) / (hi - lo)) * root.clientWidth > (capture ? 72 : 24)
              ? capture
                ? ns(b - a) + " ns"
                : b - a
              : "",
          );
          if (capture && gap) band.title = ns(b - a) + " ns between recorded compute intervals";
          band.style.left = pct(a - lo);
          band.style.width = pct(b - a);
          lane.append(band);
        }
      }
      const ends: number[] = [],
        levels: number[] = [];
      const dense = items.length > 750 || visible.length > 3000;
      if (!dense)
        for (const e of items) {
          let level = ends.findIndex((end) => end <= e.begin);
          if (level === -1) level = ends.length;
          if (level >= 5) break;
          ends[level] = e.end;
          levels.push(level);
        }
      if (dense || levels.length !== items.length) {
        const bins = small() ? 22 : 72;
        const groups = groupedStarts(items, lo, hi, bins);
        for (const [bin, list] of groups) {
          const b = label(
            button(
              "",
              () => browse(i, list, pipe + " · event starts"),
              "bar other",
              !!task && list.includes(task),
            ),
            pipe + " · " + list.length + " starts · select to inspect",
          );
          b.style.setProperty("--x", (bin * 100) / bins + "%");
          b.style.setProperty("--w", 100 / bins + "%");
          b.style.height = Math.min(34, 8 + Math.log2(list.length + 1) * 5) + "px";
          lane.append(b);
        }
        p.title = pipe + " · grouped by start time";
        kinds.add("bins");
      } else {
        if (ends.length > 1) lane.style.height = ends.length * 34 + 12 + "px";
        items.forEach((e, j) => {
          const step = role(e.step);
          const b = label(
            button(
              "",
              () => select(i, e),
              "bar " +
                step +
                (e === twin ? " twin" : "") +
                (e !== task && e.site && e.site === task?.site ? " same-site" : ""),
              e === task,
            ),
            letter(i) + " · " + detail(e),
          );
          if (e.opcode) b.title = e.opcode + " · Site " + e.site + " · " + ns(e.end - e.begin) + " ns";
          const short = e.iteration === undefined ? "" : String(e.iteration + 1);
          const long = e.opcode
            ? e.opcode
                .replace(/^WAIT_.*/, "WAIT")
                .replace(/^SET_.*/, "SET")
                .replace(/^MOV_.*/, "MOV")
                .replace(/^LOAD_.*/, "LOAD")
            : capture
              ? ns(e.end - e.begin)
              : (e.slot ?? eventLabel(e));
          b.append(el("span", "", short), el("span", "", long.length <= 10 ? long : short || "…"));
          b.style.setProperty("--x", pct(Math.max(lo, e.begin) - lo));
          b.style.setProperty("--w", pct(Math.min(hi, e.end) - Math.max(lo, e.begin)));
          if (ends.length > 1) b.style.top = 23 + 34 * levels[j] + "px";
          lane.append(b);
        });
      }
      tracks.append(group("pipe", p, lane));
    }
    root.append(group("run", name, tracks));
  });
  const legend = $("legend");
  legend.replaceChildren();
  for (const [k, text] of Object.entries({
    load: capture ? "MTE2" : "Load",
    compute: capture ? "Cube / Vector" : "Compute",
    store: capture ? "MTE3" : "Store",
    other: "Other",
    bins: "Grouped starts",
    [state.mode]: names[state.mode],
  })) {
    if (isInstruction(capture) && k === "overlap") continue;
    if (!kinds.has(k) && k !== state.mode) continue;
    const tag = el(
      "span",
      "",
      capture && k === "overlap" ? "MTE2 overlap" : capture && k === "gap" ? "Recorded compute gaps" : text,
    );
    tag.prepend(el("i", k === "bins" ? "other" : k));
    legend.append(tag);
  }
  if (capture) {
    if (isInstruction(capture)) legend.append(el("span", "total", "Outline · same PC"));
    else legend.append(el("span", "total", "Bar labels · duration (ns)"));
    return;
  }
  const totals = stats
    .map((s, i) => letter(i) + "   " + (s.metrics[state.mode] ?? "–") + "  " + units(i))
    .join("     /     ");
  legend.append(el("span", "total", totals));
}
function table(headers: string[]) {
  const table = el("table");
  const row = table.createTHead().insertRow();
  for (const text of headers) row.append(el("th", "", text));
  table.createTBody();
  return table;
}
function cell(row: HTMLTableRowElement, value: string | number) {
  const c = row.insertCell();
  c.textContent = String(value);
  c.title = c.textContent;
  return c;
}
function rowAction(row: HTMLTableRowElement, name: string, fn: () => void) {
  row.classList.add("interactive");
  row.onclick = (e) => {
    if (!(e.target as HTMLElement).closest("button")) fn();
  };
  row.insertCell().append(button(name, fn, "link"));
}
function browse(i: number, items: Task[], name: string) {
  const box = modal(name);
  box.append(el("p", "", items.length + " events · " + units(i)));
  let offset = 0;
  const more = button("Show more", () => page(), "link");
  function page() {
    for (const e of items.slice(offset, offset + 80))
      box.append(button(detail(e), () => select(i, e), "item"));
    offset += 80;
    if (offset < items.length) box.append(more);
    else more.remove();
  }
  page();
}
function details() {
  const i = state.run,
    panel = $("details"),
    idx = current();
  const h = group("title", el("h2", "", "Event details"));
  panel.replaceChildren(h);
  if (!task) {
    panel.append(el("p", "hint", "No events in this window. Try a different core or window."));
    return;
  }
  const e = task;
  h.append(
    el(
      "span",
      "",
      letter(i) + (e.iteration === undefined ? " / Unmapped" : "  /  Iteration " + (e.iteration + 1)),
    ),
    label(
      button("Record  " + e.record, () => showRecord(i, e), "link clip"),
      "Record " + e.record + " · dependencies and source",
    ),
  );
  const compact = innerWidth < 1100;
  const t = table([
    "Task",
    "Slot",
    "Start",
    "End",
    small() ? title(units(i)) : "Duration",
    compact ? "Deps" : "Predecessors",
  ]);
  const start = Math.max(0, Math.min(rows.length - 8, rows.indexOf(e) - 3));
  for (const a of rows.slice(start, start + 8)) {
    const row = t.tBodies[0].insertRow();
    if (e === a) row.className = "selected";
    rowAction(row, title(a.step), () => select(i, a));
    cell(row, a.slot ?? "–");
    cell(row, a.begin);
    cell(row, a.end);
    cell(row, a.end - a.begin);
    const last = row.insertCell(),
      deps = idx.incoming.get(a.id) ?? [];
    if (!deps.length) last.textContent = idx.issues.length ? "?" : "–";
    else {
      const first = idx.byId.get(deps[0].from)!;
      const records = deps.map((d) => idx.byId.get(d.from)!.record).join(" · ");
      const text =
        records.length > (small() ? 6 : 14)
          ? deps.length === 1 && first.id.length <= 8
            ? first.id
            : deps.length + " link" + (deps.length === 1 ? "" : "s")
          : records;
      const direct = deps.length === 1 && deps[0].basis !== "inferred";
      last.append(
        label(
          button(text, () => (direct ? select(i, first) : showRecord(i, a)), "link"),
          direct
            ? "Go to " + first.record + " · " + deps[0].kind + " · " + deps[0].basis
            : "Inspect dependencies of " + a.record,
        ),
      );
    }
  }
  panel.append(t);
  const facts = el("div", "facts");
  function fact(name: string, n: string | number | undefined) {
    const s = el("span", "", name);
    s.append(el("b", "", n ?? "–"));
    facts.append(s);
  }
  const deps = (idx.incoming.get(e.id) ?? []).filter((d) => d.basis !== "inferred");
  const prior = e.iteration === undefined ? [] : (viewport[i].compute.get(e.iteration - 1) ?? []);
  const prev = prior.length === 1 ? prior[0] : undefined;
  const links = (k: string) => deps.filter((d) => d.kind === k).map((d) => idx.byId.get(d.from)!);
  const ready = links("ready"),
    reuse = links("reuse");
  if (e.step === "compute" && e.iteration !== undefined) {
    const inputs = ready.filter((t) => t.step === "load");
    fact(compact ? "Prev. end" : "Prev. compute end", prev?.end);
    fact("Input ready", inputs.length ? inputs.reduce((a, t) => Math.max(a, t.end), 0) : undefined);
    const hole = stats[i].holes.find(([, end]) => end === e.begin);
    const exact =
      prev &&
      prev.end <= e.begin &&
      prev.end >= state.windows[i][0] &&
      idx.run.coverage.state === "complete" &&
      viewport[i].compute.get(e.iteration)?.length === 1;
    fact(small() ? "Gap" : "Compute gap", exact ? (hole ? hole[1] - hole[0] : 0) : undefined);
  } else if (e.step === "load") {
    fact(small() ? "Freed" : "Slot released", reuse.length === 1 ? reuse[0].end : undefined);
    fact("Load start", e.begin);
    fact(
      "Overlap",
      prev ? Math.max(0, Math.min(prev.end, e.end) - Math.max(prev.begin, e.begin)) : undefined,
    );
  } else if (e.step === "store") {
    fact(small() ? "Computed" : "Compute end", ready.length === 1 ? ready[0].end : undefined);
    fact("Store start", e.begin);
    fact(compact ? "End" : "Store end", e.end);
  } else {
    fact("Pipe", e.pipe);
    fact("Start", e.begin);
    fact("End", e.end);
  }
  panel.append(facts);
  const linksRow = group("hint");
  if (rows.length > 8)
    linksRow.append(button("Browse " + rows.length + " events", () => browse(i, rows, "Events"), "link"));
  if (indexes.length > 1 && !twin)
    linksRow.append(linksRow.childNodes.length ? "   ·   No unique match" : "No unique match");
  if (e.location)
    linksRow.append(
      (linksRow.childNodes.length ? "   ·   " : "") +
        e.location.basis +
        " · " +
        e.location.module +
        " #" +
        e.location.line,
    );
  if (linksRow.childNodes.length) panel.append(linksRow);
}

const fields = {
  span: "Trace span",
  ii: "Initiation interval (II)",
  active: "Active compute",
  ...names,
  ratio: "Load coverage",
  busy: "Any activity",
  share: "Compute share",
};
type Metric = keyof typeof fields;
function format(n: number | null, pct: boolean, delta = false) {
  if (n === null) return "–";
  const num = Number(n.toFixed(1));
  return (delta && num > 0 ? "+" : "") + String(num).replace("-", "−") + (pct ? (delta ? " pp" : "%") : "");
}
function summary() {
  const panel = $("summary"),
    pair = indexes.length === 2,
    comparable = pair && !reasons.length;
  const win = sharedScale() ? interval(state.windows[0]) + " " + units(0) : "Separate scales";
  panel.replaceChildren(
    group(
      "title",
      el("h2", "", "Run summary"),
      label(
        button(
          expanded ? "Less" : "More",
          () => {
            expanded = !expanded;
            state.expanded = expanded;
            summary();
          },
          "link",
        ),
        "Toggle additional metrics",
      ),
      button((small() ? "" : "Window   ") + win, windowDialog, "link clip"),
    ),
  );
  const headers = [
    "Metric",
    ...indexes.map(
      ({ run }, i) =>
        letter(i) +
        (innerWidth >= 1220 ? "   " + run.variant : "") +
        (!sharedScale() ? " · " + units(i) : ""),
    ),
  ];
  if (comparable) headers.push("B − A");
  const t = table(headers);
  for (const key of Object.keys(fields) as Metric[]) {
    if (!expanded && (key === "busy" || key === "share")) continue;
    if (key === "ii" && !indexes.some((x) => x.run.loopII)) continue;
    const values = stats.map((s) => s.metrics[key]),
      pct = key === "ratio" || key === "share";
    const row = t.tBodies[0].insertRow();
    if (key === state.mode) row.className = "metric";
    if (key === "gap" || key === "overlap") rowAction(row, names[key], () => mode(key));
    else cell(row, key === "ii" && tiny() ? "Initiation interval" : fields[key]);
    for (const [i, n] of values.entries()) {
      const c = cell(row, format(n, pct));
      if (n === null) c.title = "Unavailable. Check coverage, task roles and window.";
      else if ((key === "gap" || key === "overlap") && n > 0) {
        const text = c.textContent!;
        c.replaceChildren(
          label(
            button(text, () => intervals(i, key), "link"),
            letter(i) + " · " + names[key] + " intervals",
          ),
        );
      }
    }
    if (comparable) {
      const [a, b] = values;
      cell(row, format(a !== null && b !== null ? b - a : null, pct, true)).className = "delta";
    }
  }
  panel.append(t);
  if (stats.some((s) => Object.values(s.metrics).includes(null)))
    panel.append(el("p", "hint", "–  Unavailable for this source, coverage or window."));
}
function intervals(i: number, m: Selection["mode"]) {
  mode(m);
  const box = modal(letter(i) + " · " + names[m]);
  const spans = m === "gap" ? stats[i].holes : stats[i].blocks;
  box.append(
    el("p", "", spans.length + " intervals · " + units(i) + " · Select an interval to inspect its events."),
  );
  let offset = 0;
  const more = button("Show more", () => page(), "link");
  function page() {
    for (const [a, b] of spans.slice(offset, offset + 80)) {
      box.append(
        button(
          interval([a, b]) + "   ·   " + clock(b - a) + " " + units(i),
          () => {
            const items = stats[i].visible.filter((e) =>
              m === "gap"
                ? e.step === "compute" && (e.end === a || e.begin === b)
                : ["load", "compute"].includes(e.step) && inWindow(e, [a, b]),
            );
            browse(i, items, interval([a, b]) + " · " + names[m]);
          },
          "item",
        ),
      );
    }
    offset += 80;
    if (offset < spans.length) box.append(more);
    else more.remove();
  }
  page();
}

function attachSource(box: HTMLElement, run: RunIndex["run"], e: Task) {
  const loc = e.location!;
  if (loc.basis !== "direct" || !run.artifactSha256 || !run.sourceSha256) {
    box.append(
      el(
        "p",
        "hint",
        loc.basis === "candidate"
          ? "Candidate location only. Direct navigation is disabled."
          : "Missing build or trace digest. Direct navigation is disabled.",
      ),
    );
    return;
  }
  const file = el("input"),
    meta = el("input");
  file.type = meta.type = "file";
  meta.accept = ".json";
  const a = el("label", "", "Build descriptor (.json)"),
    b = el("label", "", "Source file");
  const opened = capture;
  const digest = opened?.generatedSha256;
  a.append(meta);
  b.append(file);
  const result = el("div", "hint");
  const verify = button(
    "Check and show line",
    async () => {
      const info = meta.files?.[0],
        src = file.files?.[0] ?? (digest ? localSource : undefined);
      if ((!info && !digest) || !src) {
        result.textContent = digest ? "Choose the matching generated source file." : "Choose both files.";
        return;
      }
      if ((info?.size ?? 0) > 65536 || src.size > maxSource) {
        result.textContent = "Descriptor limit 64 KiB. Source limit 8 MiB.";
        return;
      }
      verify.disabled = true;
      try {
        const lines = digest
          ? await generatedLines(digest, loc.line, new Uint8Array(await src.arrayBuffer()))
          : await sourceLines(
              run,
              e,
              new Uint8Array(await info!.arrayBuffer()),
              new Uint8Array(await src.arrayBuffer()),
            );
        if (!verify.isConnected || !dialog.open || (digest && opened !== capture)) return;
        if (digest) localSource = src;
        const code = el("pre", "snippet");
        for (const { line, text, active } of lines) {
          code.append(el("span", active ? "line-focus" : "", String(line).padStart(5) + "   " + text));
        }
        result.replaceChildren("Matching hashes · " + loc.module + " #" + loc.line, code);
      } catch (err) {
        result.textContent = (err as Error).message;
      } finally {
        verify.disabled = false;
      }
    },
    "primary",
  );
  file.onchange = meta.onchange = () => {
    if (digest) localSource = undefined;
    result.replaceChildren();
  };
  box.append(
    el("h3", "", "Local source"),
    el(
      "p",
      "hint",
      digest
        ? "Select the generated file from this build. Source text is excluded from reports."
        : "Use the descriptor from this build. Selected files stay local and are excluded from reports.",
    ),
    digest ? group("row", b) : group("row", a, b),
    verify,
    result,
  );
  if (digest && localSource) verify.click();
}

function showRecord(i: number, e: Task) {
  const idx = indexes[i],
    loc = e.location;
  const box = modal((capture ? "" : letter(i) + " · ") + e.record);
  box.append(
    listing({
      Event: e.id,
      [e.opcode ? "Instruction" : "Task"]: eventLabel(e),
      "PC site": e.site,
      Core: e.core,
      Pipe: e.pipe,
      Slot: e.slot,
      Interval: interval([e.begin, e.end]) + " " + units(i),
      Duration: clock(e.end - e.begin) + " " + units(i),
      Build: idx.run.build,
      Location: loc
        ? loc.level + " · " + loc.module + " #" + loc.line + " · " + loc.basis
        : "No location in this record.",
    }),
  );
  if (capture)
    box.append(
      el(
        "p",
        "",
        e.opcode
          ? "PC sites group the same address and opcode within one subcore. Iterations and dependencies are unknown."
          : "Original " +
              e.record +
              " · " +
              (e.pipe === "MARK" ? "SCALAR marker" : "recorded pipe activity") +
              ". No instruction or iteration mapping.",
      ),
      button(
        "Zoom to event",
        () => {
          dialog.close();
          zoomEvent();
        },
        "link",
      ),
    );
  if (loc) attachSource(box, idx.run, e);
  if (idx.issues.length) {
    box.append(el("p", "", idx.issues.join(" ")));
    return;
  }
  if (!capture)
    for (const direction of ["incoming", "outgoing"] as const) {
      const edges = idx[direction].get(e.id) ?? [];
      box.append(
        el("h3", "", (direction === "incoming" ? "Predecessors" : "Successors") + " (" + edges.length + ")"),
      );
      let offset = 0;
      const more = button("Show more", () => page(), "link");
      function page() {
        for (const edge of edges.slice(offset, offset + 60)) {
          const a = idx.byId.get(direction === "incoming" ? edge.from : edge.to)!;
          const d =
            e.iteration !== undefined && a.iteration !== undefined
              ? " · distance " + (direction === "incoming" ? 1 : -1) * (e.iteration - a.iteration)
              : "";
          box.append(
            button(
              a.record + " · " + detail(a) + " · " + edge.kind + " / " + edge.basis + d,
              () => select(i, a),
              "item",
            ),
          );
        }
        offset += 60;
        if (offset < edges.length) box.append(more);
        else more.remove();
      }
      page();
    }
  box.append(
    group(
      "actions",
      button(
        "Copy record ID",
        async () => {
          try {
            await navigator.clipboard.writeText(e.record);
            box.append(el("p", "", "Copied."));
          } catch {
            box.append(el("p", "", "Select and copy the record ID above."));
          }
        },
        "border",
      ),
    ),
  );
}
function runInfo() {
  const box = modal("Run details");
  if (flow) {
    const { f } = flow.model;
    if (isCounters(f)) {
      box.append(
        listing({
          Kernel: f.kernel,
          Origin: f.origin,
          Level: f.level,
          Metric: f.metrics,
          Group: f.group,
          Calls: f.calls.length,
          Marker: f.marker,
          Skipped: f.skipped,
          "CSV SHA-256": f.csvSha256,
          "Metadata SHA-256": f.infoSha256,
          "Timeline SHA-256": f.traceSha256,
        }),
        el(
          "p",
          "hint",
          "Check that profiler_info and kernel_details come from the same capture. Counters are independent of any loaded source map.",
        ),
      );
      return;
    }
    if (isTir(f)) {
      box.append(
        listing({
          Operator: f.kernel,
          Source: f.origin,
          Revision: f.revision ?? "Not supplied",
          File: f.file,
          [f.source ? "Source SHA-256" : "TIR SHA-256"]: f.sha256,
          "Launch SHA-256": f.inputs,
          ...(f.source
            ? { "Target preset": f.source.chip, Inputs: f.source.parameters }
            : { "Generated SHA-256": f.generated ?? "Not supplied", "Static sites": f.sites.length }),
          "Logical block": f.block + " of " + f.blocks,
          Mapping: mapping(f),
        }),
      );
      if (f.source)
        box.append(
          el(
            "p",
            "hint",
            flow?.baseline?.data
              ? "After version. Source lines refer to Python. Drop both original .py files to reconfigure the comparison."
              : "Static path only. Source lines refer to Python. Drop the original .py file to reconfigure an exported report.",
          ),
        );
      if (f.activity)
        box.append(
          el("h3", "", "PipeTimeline"),
          listing({
            "Trace SHA-256": f.activity.sourceSha256,
            "Artifact SHA-256": f.activity.artifactSha256,
            Records: f.activity.records.length,
            Coverage: f.activity.loss ? "Partial" : "Unknown",
          }),
        );
      return;
    }
    box.append(
      listing({
        Operator: f.kernel,
        Input: f.context,
        Source: f.origin,
        Revision: f.revision ?? "Not supplied",
        File: f.file,
        "Python SHA-256": f.sha256,
        "Generated SHA-256": f.generated,
        ...(f.extraction
          ? {
              Blocks: f.tasks,
              Iterations: f.rows,
              Parameters: f.extraction.parameters,
              "Assumed active": f.extraction.conditions.join(" · ") || "None",
            }
          : { "Task rows": f.rows, Tasks: f.tasks }),
      }),
      el(
        "p",
        "hint",
        "The operation map describes one task. Buffer release and plan steps are logical. Device captures are independent launches and cannot be aligned by row.",
      ),
    );
    for (const file of [f.activity, f.capture])
      if (file)
        box.append(
          el("h3", "", kindOf(file)),
          listing({
            Coverage: file.loss ? "Partial · profiler reported data loss" : "Unknown",
            Records: file.records.length,
            "Trace SHA-256": file.sourceSha256,
            "Artifact SHA-256": file.artifactSha256,
          }),
        );
    return;
  }
  box.append(listing(trace.workload));
  if (capture)
    box.append(
      listing({
        Format: kindOf(capture) + " schemaVersion 1",
        "Warp entries excluded": capture.extras,
        "Profiler log SHA-256": capture.logSha256,
        "Generated file SHA-256": capture.generatedSha256,
        "Generated lines": isInstruction(capture)
          ? capture.records.filter((r) => r.line).length + " / " + capture.records.length + " instructions"
          : undefined,
        "Time base": "µs → integer ps · display ns",
        "Task duration": capture.durationPs ? ns(capture.durationPs) + " ns" : "Not supplied",
        "Basic info SHA-256": capture.infoSha256,
        Subcores: current().cores.size,
        "Artifact status": capture.artifactSha256 ? "Supplied by user, binding unverified" : "Not supplied",
      }),
    );
  indexes.forEach(({ run: r, issues }, i) => {
    box.append(
      el("h3", "", letter(i) + " · " + r.variant),
      listing({
        ID: r.id,
        Source: origins[r.evidence],
        Grain: r.grain,
        Producer: r.producer,
        Build: r.build,
        ...r.conditions,
        Clock: r.clock.domain + " · " + interval(r.clock.window) + " " + units(i),
        Core: state.cores[i],
        Coverage: r.coverage.state,
        Records: r.events.length + " events · " + r.edges.length + " links",
        Artifact: r.artifactSha256,
        Input: r.sourceSha256,
      }),
    );
    for (const w of [...issues, ...r.coverage.warnings]) box.append(el("p", "", w));
  });
  box.append(
    el(
      "p",
      "hint",
      "Coverage and identity are exporter declarations. Trace span is the interval between the first and last recorded activity in the window.",
    ),
  );
}
function windowDialog() {
  const box = modal("Observation window");
  const independent = reasons.some((x) => x.startsWith("clock.") || x === "evidence");
  const ranges = state.windows
    .filter((_, i) => i === 0 || independent)
    .map(([lo, hi], i) => {
      const left = input("Start", clock(lo), "number"),
        right = input("End (exclusive)", clock(hi), "number");
      if (capture) left.field.step = right.field.step = "0.001";
      box.append(
        el("h3", "", (independent ? letter(i) + " · " : "") + units(i)),
        group("row", left.l, right.l),
      );
      return [left.field, right.field];
    });
  for (const [i, x] of indexes.entries())
    box.append(el("p", "", letter(i) + " · Available " + interval(x.run.clock.window) + " " + units(i)));
  const error = el("p");
  function apply(wins: Span[]) {
    state.windows = wins;
    calculate();
    dialog.close();
    render();
  }
  box.append(
    error,
    group(
      "actions",
      button("Reset", () => apply(indexes.map((x) => x.run.clock.window)), "border"),
      button(
        "Apply",
        () => {
          const wins = indexes.map(
            (_, i) =>
              ranges[independent ? i : 0].map((f) => (capture ? toPs(f.value) : f.valueAsNumber)) as Span,
          );
          if (
            wins.some(
              ([a, b], i) =>
                !Number.isSafeInteger(a) ||
                !Number.isSafeInteger(b) ||
                b <= a ||
                a < indexes[i].run.clock.window[0] ||
                b > indexes[i].run.clock.window[1],
            )
          ) {
            error.textContent = capture
              ? "Enter nanoseconds within the available range, up to three decimal places."
              : "Use whole ticks within each available range, with end after start.";
            return;
          }
          apply(wins);
        },
        "primary",
      ),
    ),
  );
}

function planDialog(raw: unknown) {
  const box = modal("Open TileLang loop plan");
  box.append(
    el(
      "p",
      "",
      "For TileLang schedule_info.json. Confirm a fixed loop without conditional tasks. The solver file does not identify the workload or physical cores.",
    ),
  );
  const form = el("form");
  const fields = new Map<string, HTMLInputElement>();
  for (const [a, b] of [
    ["Kernel", "Iterations"],
    ["Shape", "Dtype"],
    ["Input ID", "Build"],
    ["Variant", "Context"],
    ["Variable", "Setting"],
  ]) {
    const row = group("row");
    for (const key of [a, b]) {
      const { field, l } = input(key, "", key === "Iterations" ? "number" : "text");
      if (key === "Shape") field.placeholder = "3, 1024";
      if (key === "Context") field.placeholder = "Fixed conditions ID";
      if (key === "Variable") field.placeholder = "stage_policy";
      fields.set(key, field);
      row.append(l);
    }
    form.append(row);
  }
  const steps = input("Optional roles in task index order");
  steps.field.placeholder = "load, compute, store";
  steps.field.required = false;
  const confirm = el("input");
  confirm.type = "checkbox";
  confirm.required = true;
  const label = el("label", "subtle");
  label.append(confirm, " All tasks are active in every iteration.");
  const err = el("p"),
    submit = el("button", "primary", "Expand plan");
  form.append(group("row", steps.l), label, err, group("actions", submit));
  form.onsubmit = (ev) => {
    ev.preventDefault();
    const value = (k: string) => fields.get(k)!.value.trim();
    const meta: PlanMeta = {
      workload: {
        kernel: value("Kernel"),
        iterations: Number(value("Iterations")),
        shape: value("Shape")
          .split(/[,x× ]+/)
          .map(Number),
        dtype: value("Dtype"),
        logicalInput: value("Input ID"),
        variable: value("Variable"),
      },
      build: value("Build"),
      variant: value("Variant"),
      setting: value("Setting"),
      context: value("Context"),
      allTasksActive: true,
      steps: steps.field.value.trim() ? steps.field.value.trim().split(/[, ]+/) : undefined,
    };
    try {
      install(expand(raw, meta));
      dialog.close();
    } catch (e) {
      err.textContent = (e as Error).message;
    }
  };
  box.append(form);
}

async function readSource(f: File) {
  if (!/\.py$/i.test(f.name) || f.size > 1024 * 1024) throw Error("Choose a .py file up to 1 MiB.");
  const bytes = new Uint8Array(await f.arrayBuffer());
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const digest = await sha256(bytes);
  return { file: inspectPython(raw), name: f.name, id: digest.slice(0, 10), digest };
}
function editSource(draft: SourceDraft) {
  const id = ++request;
  addAfter = sourceForm(
    modal(draft.other ? "Compare TileLang sources" : "TileLang source"),
    draft,
    readSource,
    editSource,
    (report, next, baseline, batch) => {
      if (id !== request) return;
      const timing =
        draft === sourceDraft && draft.launch?.chip === next.launch?.chip && flow instanceof MixedPanel
          ? flow.state.timing
          : undefined;
      if (batch && draft === sourceDraft && flow instanceof MixedPanel && flow.batch) {
        const index = flow.batch.data.index;
        const pair = batch.rows[index];
        if (pair && "after" in pair) {
          batch.index = index;
          report = pair.after;
          baseline = pair.before;
        }
      }
      install(report, undefined, baseline, { timing, batch: shapeView(batch), draft: next });
      dialog.close();
    },
  );
}
function openDialog() {
  const box = modal("Open files");
  box.append(
    el(
      "p",
      "source-intro",
      "Drop one TileLang .py to see Dataflow, Buffers and Pipeline. Add After in the input form or drop two files together to compare one or more shapes. Python stays local and is never executed. Limit 1 MiB per file.",
    ),
    el(
      "p",
      "",
      "Open kernel_details.csv for device counters, optionally with profiler_info.json and trace_view.json, one or two operator reports (JSON or offline HTML, baseline then current), a 0.1 trace, two single-run traces (A then B), a TileLang schedule_info.json, or an msprof op PipeTimeline or InstrTimeline trace.json with optional OpBasicInfo.csv and matching profiler log (.log or .out).",
    ),
    el("p", "", "You can also drop files on the timeline. Files stay on this computer. Limit 64 MiB total."),
    group(
      "actions",
      button(
        "Reset view",
        () => {
          install(flow?.model.f ?? capture ?? trace);
          dialog.close();
        },
        "border",
      ),
      button(
        flow ? "Timeline demo" : "Source demo",
        () => {
          install(flow ? comparisonSample : sampleFlow);
          dialog.close();
        },
        "border",
      ),
      button("Choose files", () => $("files").click(), "primary"),
    ),
  );
}
function counterFiles(files: File[]) {
  const body = modal("Profiler files");
  const meta = input("profiler_info.json", "", "file"),
    trace = input("trace_view.json (optional)", "", "file");
  meta.field.accept = trace.field.accept = ".json";
  trace.field.required = false;
  const status = el("p", "hint", "");
  const fields = el("div", "counter-fields");
  fields.append(meta.l, trace.l);
  body.append(
    el(
      "p",
      "",
      "Choose the profiler metadata from this capture. Include its timeline to filter calls by a CPU marker.",
    ),
    fields,
    status,
    button(
      "Continue",
      () => {
        const info = meta.field.files?.[0],
          events = trace.field.files?.[0];
        if (!info) {
          status.textContent = "Select the profiler metadata.";
          return;
        }
        void openFiles([...files, info, ...(events ? [events] : [])]);
      },
      "primary",
    ),
  );
}
function counterDialog(source: Awaited<ReturnType<typeof collectCounters>>, trace?: Uint8Array<ArrayBuffer>) {
  const options = trace ? markerOptions(trace) : undefined;
  const body = modal("Device counters");
  const picker = el("select", "");
  picker.setAttribute("aria-label", "Kernel group");
  for (const g of source.groups)
    picker.add(
      new Option(g.name + " · " + g.group + " · " + g.rows.length + " calls · first row " + g.rows[0]),
    );
  const field = el("input", "");
  field.placeholder = "Rows, e.g. 3,8,13";
  field.setAttribute("aria-label", "CSV rows");
  const status = el("p", "hint", "");
  const marker = input("CPU marker"),
    skip = input("Skip first matches", "0", "number");
  skip.field.min = "0";
  body.append(
    el(
      "p",
      "",
      trace
        ? "Enter an exact CPU marker with one matching launch per occurrence. Skip earlier calls only when the workload justifies it."
        : "Use calls with the same workload. Empty row selection includes the entire group. Use ascending row numbers, starting at 1 after the CSV header.",
    ),
    picker,
  );
  const about = el("p", "hint", "");
  const describe = () => {
    const group = source.groups[picker.selectedIndex];
    about.textContent =
      group.group + " · Rows " + group.rows.slice(0, 12).join(", ") + (group.rows.length > 12 ? "…" : "");
    field.value = "";
  };
  picker.onchange = describe;
  describe();
  body.append(about);
  if (trace && options) {
    const list = el("datalist");
    list.id = "marker-options";
    for (const [name, count] of options) {
      const o = el("option");
      o.value = name;
      o.label = count + " events";
      list.append(o);
    }
    marker.field.setAttribute("list", list.id);
    const fields = el("div", "counter-fields pair");
    fields.append(marker.l, skip.l);
    body.append(list, fields);
  } else body.append(field);
  const show = button(
    "View counters",
    async () => {
      show.disabled = true;
      try {
        const g = source.groups[picker.selectedIndex];
        const rows = field.value.trim() ? field.value.split(",").map(Number) : g.rows;
        const data = trace
          ? await source.marked(g.name, trace, marker.field.value, skip.field.valueAsNumber)
          : source.select(g.name, rows);
        if (!g.rows.includes(data.calls[0].row))
          throw Error("Choose the kernel group containing these rows.");
        if (dialog.open && body.contains(show)) {
          install(data);
          dialog.close();
          body.replaceChildren();
        }
      } catch (e) {
        status.textContent = e instanceof Error ? e.message : String(e);
      } finally {
        show.disabled = false;
      }
    },
    "primary",
  );
  body.append(status, show);
}
let request = 0;
async function openFiles(files: File[]) {
  if (!files.length) return;
  picker.onLocal?.();
  if (dialog.open && addAfter && files.length === 1 && /\.py$/i.test(files[0].name))
    return addAfter(files[0]);
  const id = ++request;
  dialog.close();
  try {
    if (files.length > 3 || files.reduce((n, f) => n + f.size, 0) > limit)
      throw Error("F01 · Open up to three files totalling at most 64 MiB.");
    if (files.some((f) => /\.py$/i.test(f.name))) {
      if (files.length > 2 || files.some((f) => !/\.py$/i.test(f.name) || f.size > 1024 * 1024))
        throw Error("Choose one or two TileLang .py files up to 1 MiB each.");
      const [first, other] = await Promise.all(
        files.map(async (f, i) => {
          try {
            return await readSource(f);
          } catch (e) {
            throw Error(
              (files.length === 2 ? (i ? "After · " : "Before · ") : "") +
                f.name +
                " · " +
                (e as Error).message,
            );
          }
        }),
      );
      if (id === request) editSource({ ...first, other });
      return;
    }
    const csv = files.filter((f) => /\.csv$/i.test(f.name));
    const logs = files.filter((f) => /\.(log|out)$/i.test(f.name));
    const json = files.filter((f) => !csv.includes(f) && !logs.includes(f));
    if (csv.length === 1 && /^kernel_details\.csv$/i.test(csv[0].name)) {
      if (logs.length)
        throw Error("Choose kernel_details.csv with profiler_info.json and optional trace_view.json.");
      if (!json.length) {
        counterFiles(files);
        return;
      }
      const events = json.find((f) => /^trace_view\.json$/i.test(f.name));
      const meta = json.filter((f) => f !== events);
      if (meta.length !== 1) throw Error("Choose one profiler_info.json and optionally trace_view.json.");
      const selection = await collectCounters(
        new Uint8Array(await csv[0].arrayBuffer()),
        new Uint8Array(await meta[0].arrayBuffer()),
      );
      const trace = events ? new Uint8Array(await events.arrayBuffer()) : undefined;
      if (id === request) counterDialog(selection, trace);
      return;
    }
    if (
      !json.length ||
      json.length > 2 ||
      ((logs.length || csv.length) && (csv.length !== 1 || json.length !== 1 || logs.length > 1))
    )
      throw Error(
        "Choose one device trace.json with optional OpBasicInfo.csv and matching log, or up to two reports.",
      );
    const log = logs.length ? new Uint8Array(await logs[0].arrayBuffer()) : undefined;
    const info = csv.length ? new Uint8Array(await csv[0].arrayBuffer()) : undefined;
    if (files.length === 1 && /\.html?$/i.test(files[0].name)) {
      const report = readReport(new Uint8Array(await files[0].arrayBuffer()), files[0].name);
      if (id !== request) return;
      if (!(isTir(report.trace) || isFlow(report.trace) || isCounters(report.trace)))
        throw Error("Choose an offline operator report from KernelTempo.");
      if (isTir(report.trace) && report.trace.source && report.baseline !== undefined)
        install(report.trace, report.state as MixedState, report.baseline, {
          batch: shapeView(restoreBatch(report.batch, report.trace, report.baseline)),
        });
      else install(report.trace);
      return;
    }
    const data = await Promise.all(
      json.map(async (f) => {
        const bytes = new Uint8Array(await f.arrayBuffer());
        if (/\.html?$/i.test(f.name)) {
          if (info || log) throw Error("Open an offline operator report without a profiler log or CSV.");
          return readOperator(bytes, f.name);
        }
        return readInput(bytes, { info, log });
      }),
    );
    if (data.length > 1 && data.some(isCounters)) throw Error("Open one counter report at a time.");
    if (data.length > 1 && data.some(isCapture)) throw Error("Open one device trace at a time.");
    if (id !== request) return;
    const [a, b] = data;
    if (data.length === 2 && (isTir(b) || isFlow(b))) install(b, undefined, a);
    else if (data.length === 2) install(pair(validate(a).trace, validate(b).trace));
    else if (a && typeof a === "object" && !("format" in a) && "minimal_II" in a) planDialog(a);
    else install(a);
  } catch (e) {
    if (id === request) warn(e);
  }
}
function download(name: string, type: string, data: string) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = el("a");
  a.href = url;
  a.download = (flow?.model.f.kernel ?? trace.workload.kernel) + "-" + name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  dialog.close();
}
function reportData() {
  return {
    trace: flow?.model.f ?? capture ?? trace,
    state: flow?.state ?? state,
    baseline: flow?.baseline?.data,
    batch: flow instanceof MixedPanel && flow.batch ? saveBatch(flow.batch.data) : undefined,
  };
}
function briefDialog() {
  const preview = el("textarea", "brief-preview");
  try {
    const data = reportData();
    preview.value = agentBrief(data.trace, data.state, data.baseline, data.batch);
  } catch (e) {
    dialog.close();
    warn(e);
    return;
  }
  const box = modal("Agent brief");
  preview.readOnly = true;
  preview.spellcheck = false;
  preview.setAttribute("aria-label", "Agent brief preview");
  const status = el(
    "p",
    "hint",
    "Preview before sharing. Names, shapes and source locations may be sensitive.",
  );
  status.setAttribute("role", "status");
  const copy = button(
    "Copy brief",
    async () => {
      try {
        await navigator.clipboard.writeText(preview.value);
        status.textContent = "Copied. Paste into your agent with your question.";
      } catch {
        preview.focus();
        preview.select();
        status.textContent = "Clipboard unavailable. Use your system copy shortcut or download the file.";
      }
    },
    "primary",
  );
  box.append(
    el(
      "p",
      "",
      "Share this summary with an agent to review the current evidence. Full traces and source files stay here. Nothing is sent automatically.",
    ),
    preview,
    status,
    group(
      "actions",
      button("Back", saveDialog, "link"),
      button(
        "Download .md",
        () => download("agent-brief.md", "text/markdown;charset=utf-8", preview.value),
        "border",
      ),
      copy,
    ),
  );
}
function saveDialog() {
  const box = modal("Save locally");
  const panel = flow instanceof MixedPanel ? flow : undefined;
  const batch = panel?.batch?.data;
  const pick = panel?.state.view === "Compare" ? panel.state.compare : undefined;
  box.append(
    ...(pick
      ? [
          el(
            "p",
            "save-focus",
            "Agent brief · " +
              pick.side +
              " #" +
              (pick.index + 1) +
              (pick.instruction === undefined
                ? ""
                : " · Vector " + pick.vectorLane + " · Instruction " + (pick.instruction + 1)) +
              " · " +
              pick.sha256.slice(0, 10),
          ),
        ]
      : []),
    el(
      "p",
      "",
      batch
        ? "Offline HTML keeps all shape pairs and the selected pipeline. Shape metrics exports all rows as JSON, including model settings and failed rows."
        : "Choose Agent brief to preview a Markdown summary for your assistant.",
    ),
    el(
      "p",
      "",
      batch
        ? "Trace JSON includes only After for the selected shape. Agent brief adds a batch overview to the selected shape."
        : flow?.baseline?.data
          ? panel?.comparable()
            ? "Offline HTML keeps both versions. Trace JSON includes only After."
            : "Offline HTML includes both operator reports. Trace JSON contains only the current implementation."
          : "The offline HTML report also keeps the current view and selection.",
    ),
    group(
      "actions",
      button("Agent brief", briefDialog, "border"),
      ...(batch
        ? [
            button(
              "Shape metrics",
              () =>
                download(
                  "shape-metrics.json",
                  "application/json",
                  JSON.stringify(summarizeBatch(batch, panel?.state.timing), null, 2),
                ),
              "border",
            ),
          ]
        : []),
      button(
        "Trace JSON",
        () => download("trace.json", "application/json", JSON.stringify(flow?.model.f ?? capture ?? trace)),
        "border",
      ),
      button("Offline HTML", () => picker.offline(), "primary"),
    ),
  );
}
const picker = $("files") as SourcePicker;
picker.offline = () => {
  const data = JSON.stringify(reportData()).replaceAll("<", "\\u003c");
  download("report.html", "text/html", "<!doctype html>\n" + shell.replace(source, () => data));
};
picker.parameters = () => (flow instanceof MixedPanel ? (flow.model.f.source?.parameters ?? "{}") : "{}");
picker.snapshot = () =>
  sourceDraft && flow instanceof MixedPanel
    ? snapshot(sourceDraft, flow.state, flow.model.f, flow.comparable(), flow.batch?.data)
    : undefined;
picker.openSources = async (sources, signal, shared, progress = () => {}) => {
  const id = ++request;
  const alive = () => id === request && !signal.aborted;
  const loaded = await Promise.all(
    sources.map(async ({ file, ref, neighbors = [] }) => {
      try {
        const side = await readSource(file);
        const needsContext = !shared || Object.keys(shared.values).some((key) => /^[AB]\./.test(key));
        if (needsContext && picker.readHelpers) {
          const imports = inputModules(side.file);
          const stem = ref.path.split("/").at(-1)!.replace(/\.py$/, "").split("_");
          const hosts = [...new Set(neighbors)]
            .filter((n) => !imports.includes(n) && n !== "__init__.py")
            .sort(
              (a, b) => stem.filter((w) => b.includes(w)).length - stem.filter((w) => a.includes(w)).length,
            )
            .slice(0, 3);
          const names = [...imports, ...hosts];
          if (names.length) {
            const modules = await picker.readHelpers(ref, names, signal);
            signal.throwIfAborted();
            return {
              ...side,
              file: withInputContext(side.file, file.name, modules),
              modules,
              ref,
              revision: ref.sha,
            };
          }
        }
        return { ...side, ref, revision: ref.sha };
      } catch (e) {
        throw Error(file.name + " · " + (e as Error).message);
      }
    }),
  );
  if (!alive()) return;
  if (!shared) {
    editSource({ ...loaded[0], other: loaded[1], swap: loaded.length === 1 && sources[0].side === "After" });
    return;
  }
  const draft = restoreDraft(loaded, shared);
  const { after, before, batch } = await analyzeDraft(draft, alive, progress, shared.row);
  if (alive()) install(after, shared.state, before, { draft, batch: shapeView(batch) });
};
picker.onchange = () => {
  openFiles(Array.from(picker.files ?? []));
  picker.value = "";
};
$("example").onclick = () =>
  sourceDraft ? editSource(sourceDraft) : install(flow ? comparisonSample : sampleFlow);
$("open").onclick = openDialog;
$("save").onclick = saveDialog;
$("info").onclick = runInfo;
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => {
  e.preventDefault();
  if (e.dataTransfer?.files.length) openFiles(Array.from(e.dataTransfer.files));
});
document.addEventListener("keydown", (e) => {
  if (
    e.target instanceof HTMLInputElement ||
    document.body.classList.contains("home") ||
    dialog.open ||
    e.ctrlKey ||
    e.metaKey ||
    e.altKey ||
    e.target instanceof HTMLSelectElement
  )
    return;
  const key = e.key.toLowerCase();
  if (flow) {
    if (flow.key(key)) e.preventDefault();
    return;
  }
  if (capture && key === "z") zoomEvent();
  else if (capture && key === "0") resetWindow();
  else if (capture && (key === "arrowleft" || key === "arrowright")) {
    const cores = [...current().cores.keys()];
    const next = cores[cores.indexOf(state.cores[0]) + (key === "arrowleft" ? -1 : 1)];
    if (next) chooseCore(next);
  } else if (key === "a" || key === "b") switchRun(key === "a" ? 0 : 1);
  else if (key === "arrowleft" || key === "arrowright") stepBy(key === "arrowleft" ? -1 : 1);
  else if ((key === "arrowup" || key === "arrowdown") && task) {
    const next = rows[rows.indexOf(task) + (key === "arrowup" ? -1 : 1)];
    if (next) select(state.run, next);
  } else return;
  e.preventDefault();
});
let size = innerWidth;
window.addEventListener("resize", () => {
  if (size !== innerWidth) {
    size = innerWidth;
    if (!flow) render();
  }
});
const initial = JSON.parse(source);
install(initial.trace, initial.state, initial.baseline, {
  batch: shapeView(restoreBatch(initial.batch, initial.trace, initial.baseline)),
});
