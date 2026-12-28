import { performancePane } from "./performance-pane.ts";
import { review, type Review } from "./review.ts";
import { Baseline, reviewPane, reviewState, type ReviewState } from "./review-pane.ts";
import { node, box, btn, plot, stat, rule, chartRow, tickRow, panel, bytes, time, computeGaps } from "./widgets.ts";
import { analyze, activityOf, deviceEvents, waitSites, type Analysis, type Step, type Life } from "./flow.ts";
import { ns } from "../collector/pipe.ts";
import type { Task } from "./trace.ts";

type View = "Review" | "Dataflow" | "Buffers" | "Pipeline" | "Performance";
type Mode = "Plan" | "Activity" | "Instructions";
export type FlowState = ReviewState & {
  view: View;
  mode: Mode;
  row: number;
  step: string;
  buffer: string;
  core: string;
  event: string;
};
const views: View[] = ["Review", "Dataflow", "Buffers", "Pipeline", "Performance"];
const kind = (s: Step) =>
  s.pipe === "MTE2" ? "read" : s.pipe === "MTE3" ? "write" : s.pipe === "SCALAR" ? "control" : "math";
const coreTitle = (v: string) =>
  v.replace("core", "Core ").replace(".veccore", " · Vector ").replace(".cubecore", " · Cube");
export class FlowPanel {
  model: Analysis;
  baseline = new Baseline();
  report?: Review;
  state: FlowState;
  root: HTMLElement;
  modes: Mode[] = ["Plan"];
  waits: ReturnType<typeof waitSites> = [];
  series: Partial<Record<Mode, Map<string, Task[]>>> = {};
  constructor(root: HTMLElement, raw: unknown, saved?: FlowState) {
    const m = (this.model = analyze(raw)),
      f = m.f;
    this.root = root;
    if (f.activity) {
      this.series.Activity = deviceEvents(f.activity);
      this.modes.push("Activity");
    }
    if (f.capture) {
      this.series.Instructions = deviceEvents(f.capture);
      this.waits = waitSites(this.series.Instructions);
      this.modes.push("Instructions");
    }
    const view = saved && views.includes(saved.view) ? saved.view : "Review";
    const mode = saved && this.modes.includes(saved.mode) ? saved.mode : (this.modes[1] ?? "Plan");
    const validCore =
      saved &&
      (mode === "Plan"
        ? Object.values(this.series).some((v) => v.has(saved.core))
        : this.series[mode]?.has(saved.core));
    const core = validCore ? saved.core : (this.series[mode]?.keys().next().value ?? "");
    this.state = {
      ...reviewState(saved),
      view,
      mode,
      core,
      step:
        saved && m.steps.has(saved.step)
          ? saved.step
          : (
              (f.extraction ? f.steps.find((s) => s.pipe === "VECTOR") : undefined) ??
              f.steps.find((s) => !s.once) ??
              f.steps[0]
            ).id,
      row: saved && Number.isInteger(saved.row) && saved.row >= 0 && saved.row < f.rows ? saved.row : 0,
      buffer: saved && m.buffers.has(saved.buffer) ? saved.buffer : "",
      event: typeof saved?.event === "string" ? saved.event : "",
    };
  }
  get unit() {
    const name = this.model.f.extraction?.iteration ?? "row";
    return name[0].toUpperCase() + name.slice(1);
  }
  get step() {
    return this.model.steps.get(this.state.step)!;
  }
  get items() {
    return this.series[this.state.mode]?.get(this.state.core) ?? [];
  }
  select(step: Step, buffer = "", row = this.state.row, event = "") {
    Object.assign(this.state, { step: step.id, buffer, row, event });
    this.draw();
  }
  go(view: View, mode = this.state.mode) {
    const s = this.state;
    if (mode !== s.mode) {
      s.event = "";
      s.mode = mode;
    }
    s.view = view;
    const set = this.series[mode];
    if (set && !set.has(s.core)) s.core = set.keys().next().value!;
    this.draw();
  }
  key(k: string) {
    const s = this.state,
      f = this.model.f;
    if (["0", "1", "2", "3", "4"].includes(k)) this.go(views[Number(k)]);
    else if (s.view === "Review") return false;
    else if (k === "arrowleft" || k === "arrowright") {
      const rows = f.steps;
      this.select(rows[(rows.indexOf(this.step) + (k === "arrowleft" ? rows.length - 1 : 1)) % rows.length]);
    } else return false;
    return true;
  }
  draw() {
    const s = this.state,
      m = this.model,
      f = m.f,
      measured = s.view === "Pipeline" && s.mode !== "Plan";
    const savedScroll = this.root.querySelector(".flow-scroll")?.scrollLeft ?? 0;
    const focused = this.root.contains(document.activeElement)
      ? document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent
      : "";
    const tab = box("flow-tabs", ...views.map((v, i) => btn(v, () => this.go(v), "flow-tab", s.view === v)));
    if (s.view === "Performance") {
      const r = (this.report ??= review(this.model));
      this.root.replaceChildren(
        box("flow-top", tab),
        performancePane(f, r.input + r.output, s, r.pipeline, (d) => {
          s.core = d.core!;
          s.event = d.event ?? "";
          s.mode = d.view === "Instructions" ? "Instructions" : "Activity";
          this.go("Pipeline", s.mode);
        }),
      );
      return;
    }
    if (s.view === "Review") {
      const pane = reviewPane((this.report ??= review(m)), s, this, (d) => {
        const op = d.op === undefined ? undefined : m.ops[d.op];
        if (op) Object.assign(s, { step: op.step.id, row: op.row });
        s.buffer = d.buffer ?? "";
        s.event = d.event ?? "";
        if (d.core) s.core = d.core;
        if (d.view === "Activity" || d.view === "Instructions" || d.view === "Plan") {
          s.mode = d.view;
          s.view = "Pipeline";
        } else if (d.view === "Dataflow" || d.view === "Buffers") s.view = d.view;
        this.draw();
      });
      this.root.replaceChildren(box("flow-top", tab), pane);
      return;
    }
    const controls = box("flow-controls");
    if (s.view === "Pipeline") {
      const switcher = box(
        "flow-switch",
        ...this.modes.map((t) => btn(t, () => this.go("Pipeline", t), "", s.mode === t)),
      );
      controls.append(switcher);
    }
    if (measured) {
      const select = node("select");
      select.setAttribute("aria-label", "Subcore");
      for (const c of this.series[s.mode]!.keys()) select.add(new Option(coreTitle(c), c));
      select.value = s.core;
      select.onchange = () => {
        s.core = select.value;
        s.event = "";
        this.draw();
      };
      controls.append(select);
    } else {
      const rows = box("flow-switch");
      for (let i = 0; i < f.rows; i++)
        rows.append(btn(this.unit + " " + (i + 1), () => this.select(this.step, s.buffer, i), "", s.row === i));
      controls.append(rows);
    }
    this.root.replaceChildren(box("flow-top", tab, controls));
    const scope =
      f.capture && f.activity
        ? "Activity and Instructions come from separate launches."
        : f.activity
          ? "No instruction capture for build matching."
          : "Instruction records only.";
    const hint = measured
      ? ((s.mode === "Instructions" ? f.capture : f.activity)?.loss
          ? "Partial capture · Data loss reported."
          : "Coverage unknown.") +
        " Same subcore only. " +
        scope
      : s.view === "Dataflow"
        ? f.extraction
          ? f.tasks + " blocks · " + f.rows + " " + this.unit.toLowerCase() + "s per block · " + f.context
          : f.rows + " rows per task · " + f.tasks + " tasks · " + f.context
        : s.view === "Buffers"
          ? "UB lifetimes · A value stays live through the last reader. A new write also requires synchronization."
          : "Dependency model · Each operation takes one abstract step. Lane order and explicit waits constrain issue.";
    this.root.append(node("p", measured ? "flow-note device" : "flow-note", hint));
    if (s.view === "Dataflow") this.graph();
    else if (s.view === "Buffers") this.lifetimes();
    else if (measured) this.hardware();
    else this.plan();
    const scroll = this.root.querySelector(".flow-scroll");
    if (scroll) scroll.scrollLeft = savedScroll;
    const wait = this.root.querySelector<HTMLElement>(".flow-list button[aria-pressed=true]");
    if (wait && wait.parentElement)
      wait.parentElement.scrollTop =
        wait.offsetTop - wait.parentElement.offsetTop - wait.parentElement.clientHeight / 2;
    if (focused)
      Array.from(this.root.querySelectorAll<HTMLElement>("button,select"))
        .find((n) => (n.getAttribute("aria-label") || n.textContent) === focused)
        ?.focus({ preventScroll: true });
  }
  graph() {
    const { f, links, shared, input, output, repeated, saved } = this.model,
      s = this.state,
      active = this.step;
    const cols = f.columns.length,
      maxY = Math.max(...f.steps.map((t) => t.y)),
      h = maxY * 43 + 89;
    const area = box("flow-graph");
    area.style.minWidth = cols * 228 + "px";
    const headings = box(
      "flow-columns",
      ...f.columns.map((title, i) => node("span", "", "0" + (i + 1) + "   " + title)),
    );
    headings.style.gridTemplateColumns = "repeat(" + cols + ",1fr)";
    const board = box("flow-board");
    board.style.height = h + "px";
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 1000 " + h);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    const isActive = (e: (typeof links)[number]) => e.a === active || e.b === active;
    const related = new Set(links.filter(isActive).flatMap((e) => [e.a, e.b]));
    for (const e of [...links].sort((a, b) => Number(isActive(a)) - Number(isActive(b)))) {
      const { a, b, key } = e;
      const x = ((a.x + 0.87) * 1000) / cols,
        y = a.y * 43 + 43,
        x2 = ((b.x + 0.13) * 1000) / cols,
        y2 = b.y * 43 + 43;
      const path = document.createElementNS(svg.namespaceURI, "path");
      const mid = x + 130 / cols;
      path.setAttribute(
        "d",
        "M" +
          x +
          " " +
          y +
          " C" +
          mid +
          " " +
          y +
          " " +
          mid +
          " " +
          y2 +
          " " +
          (x + 245 / cols) +
          " " +
          y2 +
          " H" +
          (x2 - 3) +
          " M" +
          (x2 - 7) +
          " " +
          (y2 - 4) +
          " l5 4 -5 4",
      );
      path.setAttribute("class", (isActive(e) ? "lit " : "") + (key === "condition" ? "conditional" : ""));
      svg.append(path);
    }
    board.append(svg);
    for (const a of f.steps) {
      const n = btn(
        "",
        () => this.select(a),
        "flow-node " + kind(a) + (related.has(a) ? " neighbor" : ""),
        a === active,
      );
      n.style.left = ((a.x + 0.13) * 100) / cols + "%";
      n.style.width = 74 / cols + "%";
      n.style.top = a.y * 43 + 9 + "px";
      n.title = a.title + " · " + a.pipe + " · " + f.file + ":" + a.python;
      n.setAttribute("aria-label", a.title);
      const detail = a.bytes
        ? bytes(a.bytes) + (a.once ? " / task" : " / " + this.unit.toLowerCase())
        : a.updates?.length
          ? "In place · " + a.updates.join(" · ")
          : a.writes.join(" · ");
      n.append(node("small", "", a.pipe), node("strong", "", a.title), node("span", "", detail));
      board.append(n);
    }
    area.append(headings, board);
    this.root.append(
      box("flow-scroll", area),
      box(
        "flow-stats",
        stat(
          "MTE2 reads",
          bytes(input),
          f.extraction ? "Per block · excludes scalar reads" : "Per task · excludes scalar reads",
        ),
        stat(
          "MTE3 writes",
          bytes(output),
          f.extraction ? "Per block · selected branch" : "Per task · selected branch",
        ),
        stat(
          "Repeated input regions",
          String(repeated.length),
          f.extraction ? "Matching slices within one iteration" : "Exact region keys within one task",
        ),
        f.extraction
          ? stat(
              "UB extent",
              bytes(this.model.ubEnd),
              f.buffers.length +
                " allocations · " +
                f.buffers.reduce((n, b) => n + (b.slots ?? 1), 0) +
                " physical slots",
            )
          : stat("Shared reads saved", bytes(saved), "Against reloading each row"),
      ),
    );
    const notes = panel("Transfer review");
    for (const [, list] of repeated)
      notes.append(btn("Review " + list.map((t) => t.id).join(" / "), () => this.select(list[1])));
    if (shared.length)
      notes.append(
        rule(
          "Shared inputs",
          shared.map((t) => t.region).join(" + ") +
            " load once per task. " +
            bytes(saved * f.tasks) +
            " fewer requested across " +
            f.tasks +
            " tasks versus per-row loads.",
        ),
      );
    if (f.extraction) {
      notes.append(rule("Parameters", f.extraction.parameters));
      for (const c of f.extraction.conditions) notes.append(rule("Assumed true", c));
    }
    const forks = f.buffers.filter((b) => links.filter((e) => e.key === b.id).length > 1);
    for (const b of forks) {
      const update = f.steps.find((t) => t.updates?.includes(b.id));
      if (update) {
        notes.append(
          rule(b.id, update.title + " updates this buffer in place. The store uses the updated value."),
        );
        continue;
      }
      notes.append(
        rule(
          b.id,
          links
            .filter((e) => e.key === b.id)
            .map((e) => e.b.title)
            .join(" and ") +
            " read the same allocation. " +
            b.note,
        ),
      );
    }
    notes.append(
      node(
        "p",
        "flow-muted",
        "Byte counts describe explicit transfers. Cache hits and physical memory traffic are unknown.",
      ),
    );
    this.root.append(box("flow-bottom", this.inspector(), notes));
  }
  inspector() {
    const m = this.model,
      s = this.step;
    const item = panel(
      s.title,
      rule("Source", m.f.file + ":" + s.python + "   ·   ASC L" + s.line),
      rule(
        "Pipe",
        s.pipe + (s.once ? " · once per task" : " · " + this.unit.toLowerCase() + " " + (this.state.row + 1)),
      ),
    );
    for (const [label, keys] of [
      ["Reads", s.reads],
      ["Writes", [...s.writes, ...(s.updates ?? [])]],
    ] as const) {
      const row = box("flow-refs", node("b", "", label));
      if (!keys.length) row.append(node("span", "", s.region ?? "—"));
      for (const k of keys)
        row.append(
          btn(k + " · " + bytes(m.buffers.get(k)!.bytes), () => {
            this.state.buffer = k;
            this.go("Buffers");
          }),
        );
      item.append(row);
    }
    if (s.region && s.bytes)
      item.append(
        rule("Transfer", s.region + " · " + bytes(s.bytes) + (s.pipe === "SCALAR" ? " · scalar read" : "")),
      );
    if (this.state.view !== "Pipeline")
      item.append(
        btn("Locate in pipeline →", () => {
          this.state.event = "";
          this.go("Pipeline", m.f.capture ? "Instructions" : "Plan");
        }),
      );
    else item.append(btn("Show dataflow →", () => this.go("Dataflow")));
    return item;
  }
  lifetimes() {
    const m = this.model,
      s = this.state,
      a = this.step;
    const relevant = [...a.writes, ...a.reads];
    const id = s.buffer || a.updates?.[0] || relevant[0] || m.f.buffers[0].id;
    const selected = m.lives.find(
      (l) => l.buffer.id === id && (l.producer.step.once || l.producer.row === s.row),
    )!;
    const chart = box("flow-chart", tickRow("Dependency order", m.end, "step"));
    chart.style.setProperty("--division", (100 * Math.ceil(m.end / 8)) / m.end + "%");
    const jump = (l: Life) =>
      this.select(l.producer.step, l.buffer.id, l.producer.step.once ? s.row : l.producer.row);
    if (m.f.extraction) chart.classList.add("slot-chart");
    for (const b of [...m.f.buffers].sort((a, b) => a.offset - b.offset))
      for (let slot = 0; slot < (b.slots ?? 1); slot++) {
        const track = box("flow-track");
        const lives = m.lives.filter((l) => l.buffer === b && l.slot === slot);
        const here = lives.find((l) => l.producer.step.once || l.producer.row === s.row);
        for (const l of lives) {
          const o = l.producer;
          const life = btn(
            "",
            () => jump(l),
            "flow-life " + kind(o.step) + (relevant.includes(b.id) && l === here ? " linked" : ""),
            l === selected,
          );
          const text =
            b.id +
            " · " +
            (o.step.once ? "task" : this.unit.toLowerCase() + " " + (o.row + 1)) +
            " · [" +
            o.start +
            ", " +
            l.free +
            ")";
          life.title = text;
          life.setAttribute("aria-label", text);
          plot(life, o.start, l.free, m.end);
          if (l.free - o.start >= 2) life.textContent = o.step.once ? "Shared" : this.unit[0] + (o.row + 1);
          for (const r of l.readers) {
            const dot = node("i", "");
            dot.style.left = (100 * (r.start + 0.5 - o.start)) / (l.free - o.start) + "%";
            if (r.step.updates?.includes(b.id)) dot.className = "update";
            dot.title = r.step.title;
            life.append(dot);
          }
          track.append(life);
        }
        const row = chartRow(
          b.id + ((b.slots ?? 1) > 1 ? "[" + slot + "]" : ""),
          bytes(b.bytes),
          track,
          lives.length ? () => jump(here ?? lives[0]) : undefined,
        );
        if (b.id === id && here) row.classList.add("current");
        chart.append(row);
      }
    const memory = box("flow-track memory");
    for (const [i, n] of m.active.entries()) {
      const bar = node("span", "");
      plot(bar, i, i + 1, m.end);
      bar.style.height = (n / m.peak) * 100 + "%";
      bar.title = "Step " + i + " · " + bytes(n);
      memory.append(bar);
    }
    chart.append(chartRow("Peak live", bytes(m.peak), memory));
    this.root.append(
      box("flow-scroll", chart),
      box(
        "flow-key",
        node("span", "", "Bars · write through last reader"),
        node(
          "span",
          "",
          m.f.steps.some((t) => t.updates?.length)
            ? "Ticks · reads / double ticks · in-place writes"
            : "Ticks · reads",
        ),
        node("span", "", "UB extent · " + bytes(m.ubEnd)),
        node("span", "", "Logical steps · no hardware timing"),
      ),
    );
    const l = selected,
      b = l.buffer;
    const offset = b.offset + l.slot * b.bytes;
    const lifeInfo = panel(
      b.id + ((b.slots ?? 1) > 1 ? "[" + l.slot + "]" : "") + "  ·  " + bytes(b.bytes),
      rule("UB bytes", "[" + offset + ", " + (offset + b.bytes) + ")"),
      rule("Layout", b.note),
      rule(
        "Lifetime",
        "[" + l.producer.start + ", " + l.free + ") · can be overwritten after step " + (l.free - 1),
      ),
      rule(
        "Next write",
        l.next ? this.unit + " " + (l.next.row + 1) + " · step " + l.next.start : "None in this task",
      ),
    );
    const guard = m.f.guards.find(
      (g) => g.kind === "reuse" && (g.to === l.producer.step.id || g.protects?.includes(id)),
    );
    if (l.next && guard) {
      lifeInfo.append(rule("Reuse guard", "L" + guard.line + " · " + guard.note));
      const link = this.waitLink(guard.line, guard.to);
      lifeInfo.append(
        link ??
          btn("Review in plan →", () => {
            s.step = guard.to;
            this.go("Pipeline", "Plan");
          }),
      );
    }
    const usage = panel("Access order");
    for (const o of [l.producer, ...l.readers]) {
      const label =
        (o === l.producer ? "Write" : o.step.updates?.includes(b.id) ? "Update" : "Read") +
        " · " +
        o.step.title +
        " · step " +
        o.start;
      usage.append(
        btn(
          label,
          () => {
            this.state.step = o.step.id;
            this.state.row = o.row;
            this.go("Dataflow");
          },
          "flow-access",
        ),
      );
    }
    this.root.append(box("flow-bottom", lifeInfo, usage));
  }
  showWait(event: Task, step: string) {
    Object.assign(this.state, {
      step,
      view: "Pipeline",
      mode: "Instructions",
      core: event.core,
      event: event.id,
    });
    this.draw();
  }
  waitLink(line: number, step: string) {
    const series = this.series.Instructions;
    if (!series) return;
    const core = this.state.core || series.keys().next().value;
    if (!core) return;
    const waits = activityOf(series.get(core) ?? []).waits.filter((e) => e.location?.line === line);
    if (!waits.length) return;
    return btn(
      "Longest recorded wait at L" +
        line +
        " · " +
        time(waits[0].end - waits[0].begin) +
        " · " +
        coreTitle(core) +
        " →",
      () => this.showWait(waits[0], step),
    );
  }
  plan() {
    const m = this.model;
    const chart = box("flow-chart", tickRow("Issue model", m.end, "step"));
    chart.style.setProperty("--division", (100 * Math.ceil(m.end / 8)) / m.end + "%");
    for (const pipe of new Set(m.f.steps.map((t) => t.pipe))) {
      const track = box("flow-track plan");
      for (const op of m.ops.filter((o) => o.step.pipe === pipe)) {
        const t = op.step;
        const b = btn(
          t.id,
          () => this.select(t, "", op.row),
          "flow-op " + kind(t),
          t === this.step && (!!t.once || op.row === this.state.row),
        );
        b.title =
          t.title +
          " · step " +
          op.start +
          (t.once ? "" : " · " + this.unit.toLowerCase() + " " + (op.row + 1));
        b.setAttribute("aria-label", b.title);
        plot(b, op.start, op.end, m.end);
        track.append(b);
      }
      chart.append(chartRow(pipe, "", track));
    }
    this.root.append(box("flow-scroll", chart));
    const guard = panel("Synchronization review");
    for (const g of m.f.guards) {
      const target = g.kind === "drain" ? g.from : g.to;
      const item = btn(
        "L" +
          g.line +
          " · " +
          m.steps.get(g.from)!.title +
          " → " +
          (m.steps.get(g.to)?.title ?? "Exit") +
          " · " +
          g.kind,
        () => this.select(m.steps.get(target)!),
        "flow-access",
      );
      const selected =
        [g.from, g.to].includes(this.step.id) || g.protects?.some((k) => this.step.writes.includes(k));
      if (selected) item.classList.add("here");
      guard.append(item);
      if (selected) {
        guard.append(node("p", "flow-muted", g.note));
        const link = this.waitLink(g.line, target);
        if (link) guard.append(link);
      }
    }
    const left = this.inspector();
    if (m.f.extraction)
      left.append(
        node(
          "p",
          "flow-muted",
          "Each tick is a dependency step. Guards describe synchronization in the compiled path. Use Activity for device time when available.",
        ),
      );
    if (this.waits.length) {
      const sites = box("flow-sites");
      const status = m.f.capture?.loss ? "Partial capture" : "Coverage unknown";
      left.append(
        node("h2", "flow-site-title", "Longest waits by source line"),
        node(
          "p",
          "flow-muted",
          status +
            " · Separate instruction capture. Select a row to open its longest record across sampled subcores.",
        ),
        sites,
      );
      for (const { line, count, longest } of this.waits) {
        const g = m.f.guards.find((item) => item.line === line);
        const target = g ? (g.kind === "drain" ? g.from : g.to) : this.state.step;
        const item = btn("", () => this.showWait(longest, target), "flow-access");
        item.append(
          node("span", "", "L" + line + " · " + count + " " + (count === 1 ? "record" : "records")),
          node("span", "", coreTitle(longest.core)),
          node("strong", "", time(longest.end - longest.begin)),
        );
        sites.append(item);
      }
    }
    this.root.append(box("flow-bottom", left, guard));
  }
  hardware() {
    const m = this.model,
      s = this.state,
      ins = s.mode === "Instructions",
      f = ins ? m.f.capture! : m.f.activity!;
    const items = this.items;
    const summary = activityOf(items),
      stop = f.durationPs ?? items.reduce((n, e) => Math.max(n, e.end), 0);
    const chart = box("flow-chart", tickRow("Time", stop, "ns"));
    const lineOf = (e: Task) => e.location?.line;
    const guardFor = (e: Task) => m.f.guards.find((g) => g.line === lineOf(e));
    const mapped = (e: Task) => {
      const g = guardFor(e);
      return g ? m.steps.get(g.kind === "drain" ? g.from : g.to) : m.f.steps.find((t) => t.line === lineOf(e));
    };
    const matches = (e: Task) => lineOf(e) === this.step.line;
    const picked = items.find((e) => e.id === s.event) ?? items.find(matches) ?? (ins ? undefined : items[0]);
    const pick = (e: Task) => this.select(mapped(e) ?? this.step, "", s.row, e.id);
    const label = (e: Task) => (e.opcode ?? e.pipe) + " · " + time(e.begin) + " – " + time(e.end);
    for (const pipe of ["MTE2", "MTE1", "VECTOR", "CUBE", "FIXP", "MTE3", "SCALAR", "MARK"]) {
      const lane = items.filter((e) => e.pipe === pipe);
      if (!lane.length) continue;
      const track = box("flow-track hardware");
      const ends: number[] = [];
      for (const e of lane) {
        let level = ends.findIndex((x) => x <= e.begin);
        if (level < 0) level = ends.length;
        ends[level] = e.end;
        const wait = e.opcode?.startsWith("WAIT");
        const category = wait
          ? "wait"
          : e.step === "load"
            ? "read"
            : e.step === "store"
              ? "write"
              : e.step === "compute"
                ? "math"
                : "control";
        const title = wait ? "Wait" : (e.opcode ?? ns(e.end - e.begin));
        const b = btn(
          (e.end - e.begin) / stop > (title.length + 1) / 86 ? title : "",
          () => pick(e),
          "flow-op " + category + (matches(e) ? " match" : ""),
          picked === e,
        );
        b.title = label(e) + " · " + time(e.end - e.begin);
        b.setAttribute("aria-label", label(e));
        plot(b, e.begin, e.end, stop);
        b.style.top = 8 + level * 26 + "px";
        track.append(b);
      }
      track.style.height = 16 + ends.length * 26 + "px";
      chart.append(chartRow(pipe, lane.length + " events", track));
    }
    const both = box("flow-track overlap");
    for (const [a, b] of summary.both) {
      const v = node("span", "");
      plot(v, a, b, stop);
      v.title = time(b - a);
      both.append(v);
    }
    chart.append(chartRow("Overlap", time(summary.overlap), both));
    const compute = items.filter((e) => e.step === "compute");
    if (compute.length) chart.append(computeGaps(compute.map((e) => [e.begin, e.end]), stop));
    this.root.append(
      box("flow-scroll", chart),
      box(
        "flow-stats",
        stat("Movement", summary.transfer ? time(summary.transfer) : "—", "MTE2 ∪ MTE3"),
        stat("Compute", summary.compute ? time(summary.compute) : "—", "Vector / Cube"),
        stat("Overlap", summary.transfer && summary.compute ? time(summary.overlap) : "—", "Intersection of recorded activity"),
        stat(
          ins ? "Wait records" : "Intervals",
          String(ins ? summary.waits.length : items.length),
          ins ? "Amber · recorded waits" : "Includes scalar activity",
        ),
      ),
    );
    const detail = panel(picked?.opcode ?? picked?.pipe ?? this.step.title);
    if (picked) {
      detail.append(
        rule("Recorded", label(picked)),
        rule("Duration", time(picked.end - picked.begin)),
        rule("Origin", picked.record + (lineOf(picked) ? " · tl_kernel.asc:" + lineOf(picked) : "")),
      );
      const guard = guardFor(picked);
      if (guard)
        detail.append(
          rule("Guard", guard.from + " → " + guard.to + " · " + guard.kind),
          node("p", "flow-muted", guard.note),
        );
      if (mapped(picked))
        detail.append(
          btn("Show " + mapped(picked)!.title + " →", () => {
            s.step = mapped(picked)!.id;
            this.go("Dataflow");
          }),
        );
      else if (ins) detail.append(node("p", "flow-muted", "No matching operation in the source map."));
    } else
      detail.append(
        node("p", "flow-muted", "No recorded match on this subcore. Select an event to inspect its origin."),
      );
    if (ins) {
      const waits = panel(
        "Observed waits",
        node(
          "p",
          "flow-muted",
          "Sorted by duration. A wait can protect a live buffer. Iteration identity and recoverable time are unknown.",
        ),
      );
      const table = box("flow-list");
      for (const e of summary.waits) {
        const g = guardFor(e);
        const button = btn("", () => pick(e), "flow-access", picked === e);
        button.append(
          node("span", "", e.pipe + " · L" + (lineOf(e) ?? "–")),
          node("span", "", g ? g.from + " → " + g.to + " · " + g.kind : "Unmapped"),
          node("b", "", time(e.end - e.begin)),
        );
        table.append(button);
      }
      if (!summary.waits.length) table.append(node("p", "flow-muted", "No recorded wait opcode."));
      waits.append(table);
      this.root.append(box("flow-bottom", detail, waits));
    } else {
      detail.append(node("p", "flow-muted", "Activity intervals have no instruction or source identity."));
      const review = panel(
        "What overlaps?",
        node(
          "p",
          "flow-muted",
          "Striped ranges mark concurrent movement and compute. Idle time cannot be inferred from blank regions.",
        ),
      );
      if (m.f.capture)
        review.append(
          btn("Inspect waits in the separate instruction capture →", () => this.go("Pipeline", "Instructions")),
        );
      this.root.append(box("flow-bottom", detail, review));
    }
  }
}
