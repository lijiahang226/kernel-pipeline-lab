import { finder, viewport } from "./navigation.ts";
import { vectorButton, type VectorFocus } from "./vector-pane.ts";
import { performancePane } from "./performance-pane.ts";
import { timePane } from "./estimate-pane.ts";
import { selectedSource, type CompareState } from "./selection.ts";
import { comparePane } from "./compare-pane.ts";
import type { ShapeView } from "./shape-pane.ts";
import { ratesFor, type Rates } from "./estimate.ts";
import { review, type Review } from "./review.ts";
import { Baseline, reviewPane, reviewState, type ReviewState } from "./review-pane.ts";
import { analyzeTir, isTir, mapping, type Action, type ValueLife } from "./tir.ts";
import {
  node,
  box,
  btn,
  plot,
  stat,
  rule,
  chartRow,
  tickRow,
  panel,
  bytes,
  time,
  computeGaps,
} from "./widgets.ts";
const views = ["Review", "Dataflow", "Buffers", "Pipeline", "Performance", "Compare"] as const;
type View = (typeof views)[number];
export type MixedState = ReviewState &
  CompareState &
  VectorFocus & {
    timing?: Rates;
    view: View;
    index: number;
    scope: string;
    mode: string;
    core: string;
    buffer: string;
  };
const tone = (s: Action) =>
  s.bridge
    ? "write"
    : s.pipe === "MTE2"
      ? "read"
      : s.pipe === "MTE1"
        ? "control"
        : s.pipe === "CUBE"
          ? "math"
          : s.pipe === "VECTOR"
            ? "read"
            : "write";
const number = (i: number) => String(i + 1).padStart(2, "0");
const uniq = (v: number[]) => [...new Set(v)];
const label = (s: Action) => s.bridge ?? s.role + " · " + s.pipe;
const choices = (name: string, labels: string[], index: number, on: (i: number) => void) => {
  const select = node("select");
  select.setAttribute("aria-label", name);
  labels.forEach((label) => select.add(new Option(label)));
  select.selectedIndex = index;
  select.onchange = () => on(select.selectedIndex);
  return select;
};
export class MixedPanel {
  batch?: ShapeView;
  private search?: HTMLElement;
  baseline = new Baseline();
  report?: Review;
  model: ReturnType<typeof analyzeTir>;
  state: MixedState;
  root: HTMLElement;
  scopes: string[];
  modes = ["Plan"];
  cores: string[] = [];
  constructor(root: HTMLElement, raw: unknown, saved?: MixedState) {
    this.root = root;
    const m = (this.model = analyzeTir(raw)),
      f = m.f;
    if (f.source?.grid) this.modes.unshift("Estimate");
    if (f.sites.length) this.modes.push("Sync sites");
    if (f.activity) {
      this.cores = [...new Set(f.activity.records.filter((r) => !r.marker).map((r) => r.core.split(".")[0]))];
      if (this.cores.length) this.modes.push("Activity");
    }
    this.scopes = ["All", ...m.peaks.map((p) => p.space)];
    const main = f.steps.findIndex((s, i) => s.bridge && m.outgoing[i].some((v) => v.readers.length > 1));
    this.state = {
      ...reviewState(saved),
      compare: saved?.compare,
      compareZoom: saved?.compareZoom,
      compareCritical: saved?.compareCritical === true,
      vectorLane: saved?.vectorLane,
      instruction: saved?.instruction,
      view: saved && views.includes(saved.view) ? saved.view : f.source ? "Dataflow" : "Review",
      index:
        saved && Number.isInteger(saved.index) && f.steps[saved.index]
          ? saved.index
          : main >= 0
            ? main
            : Math.max(
                0,
                f.steps.findIndex((s) => s.kind === "gemm" || s.kind === "simd"),
              ),
      scope: saved && this.scopes.includes(saved.scope) ? saved.scope : "All",
      mode: saved && this.modes.includes(saved.mode) ? saved.mode : this.modes[0],
      timing: f.source?.grid ? ratesFor(f.source.chip, saved?.timing) : undefined,
      core: saved && this.cores.includes(saved.core) ? saved.core : (this.cores[0] ?? ""),
      buffer: saved && m.buffers.has(saved.buffer) ? saved.buffer : "",
    };
  }
  change(state: Partial<MixedState>) {
    const s = this.state;
    const before = this.comparable();
    const pick = before && selectedSource(s, before, this.model.f)?.pick;
    if (s.view === "Compare" && state.view && state.view !== "Compare" && pick?.side === "After") {
      Object.assign(s, {
        index: pick.index,
        buffer: "",
        vectorLane: pick.vectorLane,
        instruction: pick.instruction,
      });
    } else if (s.view !== "Compare" && state.view === "Compare" && pick?.side === "After") {
      Object.assign(pick, { index: s.index, vectorLane: s.vectorLane, instruction: s.instruction });
    }
    if (state.index !== undefined && state.index !== this.state.index) {
      this.state.instruction = undefined;
      this.state.vectorLane = undefined;
    }
    if (state.timing) this.report = undefined;
    Object.assign(this.state, state);
    this.draw();
  }
  select(index: number, buffer = "") {
    this.change({ index, buffer });
  }
  comparable() {
    const a = this.baseline.data;
    return this.model.f.source?.grid && isTir(a) && a.source?.grid ? a : undefined;
  }
  key(k: string) {
    if (["0", "1", "2", "3", "4"].includes(k) || (k === "5" && this.comparable()))
      this.change({ view: views[Number(k)] });
    else if (this.state.view === "Review" || this.state.view === "Compare") return false;
    else if (k === "arrowleft" || k === "arrowright") {
      const count = this.model.f.steps.length;
      this.select((this.state.index + (k === "arrowleft" ? count - 1 : 1)) % count);
    } else return false;
    return true;
  }
  draw() {
    const s = this.state,
      f = this.model.f;
    const baseline = this.comparable();
    if (!baseline) this.batch = undefined;
    if (s.view === "Compare" && !baseline) s.view = "Review";
    const tabs = box(
      "flow-tabs",
      ...views
        .filter((v) => v !== "Compare" || baseline)
        .map((v) => btn(v, () => this.change({ view: v }), "flow-tab", s.view === v)),
    );
    const reveal = new ResizeObserver(() => {
      if (!tabs.isConnected) {
        reveal.disconnect();
        return;
      }
      const current = tabs.querySelector<HTMLElement>('[aria-pressed="true"]');
      if (current && tabs.scrollWidth > tabs.clientWidth)
        tabs.scrollLeft =
          current.getBoundingClientRect().left - tabs.getBoundingClientRect().left + tabs.scrollLeft - 12;
    });
    reveal.observe(tabs);
    if (baseline && s.view !== "Compare") {
      let context = f.source!.parameters;
      try {
        const inputs = JSON.parse(context);
        const keys = this.batch?.data.columns ?? Object.keys(inputs);
        context = keys.map((k) => k + "=" + JSON.stringify(inputs[k])).join(", ");
      } catch {
        /* Older source reports can carry free-form parameters. */
      }
      const t = node("span", "version-context", "After · " + f.file + " · " + context);
      t.title = t.textContent + " · " + f.sha256.slice(0, 10) + " · " + f.source!.parameters;
      tabs.append(t);
    }
    if (this.batch && s.view !== "Compare") {
      const batch = this.batch.data;
      tabs.append(
        btn(
          "Shape " + (batch.index + 1) + " of " + batch.rows.length,
          () => this.change({ view: "Compare" }),
          "flow-link",
        ),
      );
    }
    if (s.view === "Compare" && baseline) {
      this.root.replaceChildren(
        box("flow-top", tabs),
        comparePane(
          baseline,
          this.model,
          s.timing,
          (timing) => this.change({ timing }),
          s,
          this.batch?.draw(s.timing),
        ),
      );
      return;
    }
    if (s.view === "Performance") {
      const r = (this.report ??= review(this.model, s.timing));
      this.root.replaceChildren(
        box("flow-top", tabs),
        performancePane(f, r.input + r.output, s, r.pipeline, (d) => {
          this.change({ view: "Pipeline", mode: "Activity", core: d.core!.split(".")[0] });
        }),
      );
      return;
    }
    if (s.view === "Review") {
      const pane = reviewPane((this.report ??= review(this.model, s.timing)), s, this, (d) => {
        const b = d.buffer ? this.model.buffers.get(d.buffer) : undefined;
        this.change({
          view: d.view === "Dataflow" || d.view === "Buffers" ? d.view : "Pipeline",
          mode: this.modes.includes(d.view) ? d.view : "Plan",
          index: d.op ?? s.index,
          scope: b?.space ?? "All",
          buffer: b?.id ?? "",
          core: d.core?.split(".")[0] ?? s.core,
        });
      });
      this.root.replaceChildren(box("flow-top", tabs), pane);
      return;
    }
    const controls = box("flow-controls mixed");
    if (s.view === "Buffers")
      controls.append(
        choices("Storage", this.scopes, this.scopes.indexOf(s.scope), (i) =>
          this.change({ scope: this.scopes[i], buffer: "" }),
        ),
      );
    if (s.view === "Pipeline" && this.modes.length > 1)
      controls.append(
        box(
          "flow-switch",
          ...this.modes.map((t) => btn(t, () => this.change({ mode: t }), "", s.mode === t)),
        ),
      );
    const logical = s.view !== "Pipeline" || s.mode === "Plan" || s.mode === "Estimate";
    if (logical)
      controls.append(
        choices(
          "Operation",
          f.steps.map((t, i) => number(i) + "   " + t.title + "   ·   " + t.path),
          s.index,
          (i) => this.select(i),
        ),
      );
    else if (s.mode === "Activity")
      controls.append(
        choices("Physical core", this.cores, this.cores.indexOf(s.core), (i) =>
          this.change({ core: this.cores[i] }),
        ),
      );
    if (logical && f.steps.length > 80) {
      this.search ??= finder(
        "Find operation",
        f.steps.map((t, i) => "#" + (i + 1) + " " + t.title + " L" + t.line + " " + t.path),
        (i) => this.select(i),
        () => this.state.index,
      );
      controls.append(this.search);
    }
    if (logical && f.steps[s.index].programs) controls.append(vectorButton(f, s.index, s));
    const focused = this.root.contains(document.activeElement)
      ? document.activeElement?.getAttribute("aria-label")
      : null;
    this.root.replaceChildren(box("flow-top", tabs, controls));
    const uncertainty = f.steps.find((t) => t.kind === "copy" && t.programNote);
    if (uncertainty)
      this.root.append(node("p", "flow-note", "L" + uncertainty.line + " · " + uncertainty.programNote));
    if (f.steps.some((t) => t.title.startsWith("SIMT bound ")))
      this.root.append(
        node(
          "p",
          "flow-note",
          "Data-dependent SIMT branches are combined. Work and traffic are upper estimates.",
        ),
      );
    if (!logical) {
      if (s.mode === "Activity") this.activity();
      else this.sites();
      return;
    }
    if (s.view === "Pipeline" && s.mode === "Estimate") {
      timePane(
        this.root,
        this.model,
        s.index,
        s.timing,
        (j) => this.select(j),
        (timing) => this.change({ timing }),
        this.details(),
      );
      const active = this.root.querySelector<HTMLElement>(".est-track button[aria-pressed=true]");
      const scroll = this.root.querySelector<HTMLElement>(".flow-scroll");
      if (active && scroll)
        scroll.scrollLeft =
          active.getBoundingClientRect().left -
          scroll.getBoundingClientRect().left +
          (active.offsetWidth -
            scroll.clientWidth -
            (scroll.querySelector<HTMLElement>(".flow-label")?.offsetWidth ?? 0)) /
            2;
      return;
    }
    const msg =
      s.view === "Dataflow"
        ? f.origin.startsWith("Synthetic example")
          ? "Drop one .py file for analysis or two to compare · Click a node to follow the data."
          : "Two hops from selection · Click a node to follow the data."
        : s.view === "Buffers"
          ? "Write through final read · UB per Vector, L1 and L0 per Cube · Logical slots."
          : "Earliest issue · One slot per operation · Lane order, data and reuse dependencies only. No measured times.";
    this.root.append(
      node(
        "p",
        "flow-note",
        `Block ${f.block} / ${f.blocks}   ·   ${mapping(f)}   ·   ${f.steps.length} operations   ·   ${msg}`,
      ),
    );
    if (s.view === "Dataflow") this.graph();
    else if (s.view === "Buffers") this.lifetimes();
    else this.plan();
    const scroll = this.root.querySelector<HTMLElement>(".flow-scroll"),
      here = scroll?.querySelector<HTMLElement>("button[aria-pressed=true]");
    if (scroll && here)
      scroll.scrollLeft =
        here.getBoundingClientRect().left -
        scroll.getBoundingClientRect().left +
        (here.offsetWidth - scroll.clientWidth) / 2;
    if (focused)
      Array.from(this.root.querySelectorAll<HTMLElement>("button,select"))
        .find((n) => n.getAttribute("aria-label") === focused)
        ?.focus({ preventScroll: true });
  }
  link(i: number) {
    const t = this.model.f.steps[i];
    return btn(number(i) + "  " + t.title, () => this.select(i));
  }
  details() {
    const m = this.model,
      i = this.state.index,
      t = m.f.steps[i];
    const refs = (name: string, ids: string[]) =>
      box(
        "flow-refs",
        node("b", "", name),
        ...ids.map((id) => {
          const b = m.buffers.get(id)!;
          return b.space === "GM"
            ? node("span", "", b.name + " · GM")
            : btn(b.name + " · " + b.space, () =>
                this.change({ view: "Buffers", scope: b.space, buffer: id }),
              );
        }),
      );
    const detail = panel(
      number(i) + "   " + t.title,
      rule("Engine", label(t) + (t.bridge ? " · " + t.pipe : "")),
      rule(
        "Location",
        (m.f.source ? "Python L" + t.line : "Node " + t.node + (t.line ? " · Source L" + t.line : "")) +
          " · " +
          t.path,
      ),
    );
    if (t.stage !== undefined)
      detail.append(rule("Pipeline", "Stage " + t.stage + " · Wave " + t.wave + " (logical)"));
    if (t.ops) detail.append(rule("Vector " + t.vectors!.join(" + "), t.ops.join(" · ")));
    if (t.programNote)
      detail.append(rule(t.kind === "copy" ? "Coverage" : "Instruction detail", t.programNote));
    if (t.direct)
      detail.append(rule("Direct GM", bytes(t.direct[0]) + " read · " + bytes(t.direct[1]) + " written"));
    if (t.dims) detail.append(rule("M × N × K", t.dims.join(" × ")));
    if (t.mmad)
      detail.append(
        rule("MMAD sites", t.mmad.map((n) => "L" + n).join(" · ") + " · Shape and accumulator mode match"),
      );
    if (t.bytes)
      detail.append(
        rule(
          "Transfer",
          bytes(t.bytes) +
            (t.dual ? " · Dual copy" : "") +
            (t.overlap ? " · " + bytes(t.overlap) + " shared input" : ""),
        ),
      );
    if (t.reads.length)
      detail.append(refs(t.kind === "copy" && t.reads.length > 1 ? "Read / retain" : "Read", t.reads));
    detail.append(refs("Write", t.writes));
    return detail;
  }
  graph() {
    const m = this.model,
      f = m.f,
      i = this.state.index;
    const left = (j: number) => m.incoming[j].map((v) => v.from),
      right = (j: number) => m.outgoing[j].flatMap((v) => v.readers);
    const a = uniq(left(i)),
      b = uniq(right(i));
    const groups = [
      uniq(a.flatMap(left)).filter((j) => !a.includes(j)),
      a,
      [i],
      b,
      uniq(b.flatMap(right)).filter((j) => !b.includes(j)),
    ];
    const names = ["Upstream", "Inputs", "Selection", "Consumers", "Downstream"];
    const cols = groups.filter((c) => c.length);
    const rows = Math.max(2, ...cols.map((c) => c.length)),
      h = rows * 84 + 12;
    const grid = box("flow-graph mixed-graph");
    const headings = box(
      "flow-columns",
      ...names.flatMap((t, j) => (groups[j].length ? [node("span", "", t)] : [])),
    );
    headings.style.gridTemplateColumns = "repeat(" + cols.length + ", 1fr)";
    grid.style.minWidth = cols.length * 220 + "px";
    const board = box("flow-board");
    board.style.height = h + "px";
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 " + cols.length * 200 + " " + h);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    board.append(svg);
    const y = (col: number, row: number) => h / 2 + (row - (cols[col].length - 1) / 2) * 84;
    cols.forEach((list, col) =>
      list.forEach((j, row) => {
        const t = f.steps[j],
          cy = y(col, row),
          title = number(j) + "  " + t.title;
        const n = btn("", () => this.select(j), "flow-node " + tone(t), i === j);
        n.title = title + " · " + label(t);
        n.setAttribute("aria-label", title);
        n.style.left = ((col + 0.08) * 100) / cols.length + "%";
        n.style.width = 84 / cols.length + "%";
        n.style.top = cy - 34 + "px";
        const short = t.title.includes(" → ") ? "To " + m.buffers.get(t.writes[0])!.name : t.title;
        n.append(
          node("small", "", number(j)),
          node("strong", "", short),
          node("span", "", label(t) + (t.overlap ? " · shared" : "")),
        );
        board.append(n);
        if (!col) return;
        cols[col - 1].forEach((prev, r) => {
          if (!left(j).includes(prev)) return;
          const edge = document.createElementNS(svg.namespaceURI, "path"),
            x = col * 200,
            py = y(col - 1, r);
          edge.setAttribute(
            "d",
            `M ${x - 16} ${py} C ${x} ${py} ${x} ${cy} ${x + 13} ${cy} m -4 -4 l 5 4 -5 4`,
          );
          if (i === j || i === prev) edge.setAttribute("class", "lit");
          svg.append(edge);
        });
      }),
    );
    grid.append(headings, board);
    const hand = f.steps.filter((t) => t.bridge),
      toCube = hand.filter((t) => t.role === "Vector").length;
    const shared = panel("Repeated reads");
    f.steps.forEach((t, j) => {
      const prev = m.repeated.get(j);
      if (t.overlap || prev !== undefined)
        shared.append(
          box(
            "flow-access",
            this.link(j),
            node(
              "span",
              "",
              t.overlap ? bytes(t.overlap) + " · Vector 0 ∩ 1" : "Same slice as " + number(prev!),
            ),
          ),
        );
    });
    if (!m.overlap && !m.repeated.size)
      shared.append(node("p", "flow-muted", "No matching slices in this block."));
    shared.append(
      node(
        "p",
        "flow-muted",
        "Both Vector lanes may need the same data. Counts exclude scalar accesses and other blocks.",
      ),
    );
    this.root.append(
      box("flow-scroll", grid),
      box(
        "flow-stats",
        stat("GM reads", bytes(m.read), "Requested by this block"),
        stat("GM writes", bytes(m.write), "Requested by this block"),
        stat("Shared reads", bytes(m.overlap), "Intersection of Vector slices"),
        stat("Handoffs", String(hand.length), toCube + " to Cube · " + (hand.length - toCube) + " to Vector"),
      ),
      box("flow-bottom", this.details(), shared),
    );
  }
  chart() {
    const m = this.model,
      chart = box("flow-chart mixed-chart", tickRow("Issue", m.slots, "slot"));
    chart.style.minWidth = Math.max(960, 250 + m.slots * 30) + "px";
    chart.style.setProperty("--division", (100 * Math.ceil(m.slots / 8)) / m.slots + "%");
    return chart;
  }
  lifetimes() {
    const m = this.model,
      s = this.state,
      i = s.index;
    const chart = this.chart(),
      peaks = box("mixed-peaks");
    for (const p of m.peaks)
      peaks.append(
        btn(
          p.space + "   " + bytes(p.peak) + " / " + bytes(p.allocated),
          () => this.change({ scope: s.scope === p.space ? "All" : p.space, buffer: "" }),
          "",
          s.scope === p.space,
        ),
      );
    const links = panel("Value history");
    if (!m.local.length) {
      for (const b of m.f.buffers) {
        const access = m.f.steps.flatMap((t, j) =>
          t.reads.includes(b.id) || t.writes.includes(b.id) ? [j] : [],
        );
        if (!access.length) continue;
        const lane = box("flow-track");
        for (const j of access) {
          const step = m.f.steps[j];
          const bar = btn(
            number(j),
            () => this.select(j),
            "flow-life " + (step.writes.includes(b.id) ? "write" : "read"),
          );
          bar.style.left = (m.issues[j] * 100) / m.slots + "%";
          bar.style.width = 100 / m.slots + "%";
          bar.title = b.name + " · " + step.title;
          lane.append(bar);
        }
        chart.append(chartRow(b.name, b.space, lane, () => this.select(access[0])));
      }
    }
    let shown = 0;
    for (const b of m.local) {
      if (s.scope !== "All" && s.scope !== b.space) continue;
      const lane = box("flow-track");
      const values = m.values.filter((v) => v.id === b.id);
      for (const v of values) {
        const from = m.issues[v.from],
          end = Math.max(from, ...v.readers.map((r) => m.issues[r])) + 1;
        const active = (v.from === i || v.readers.includes(i)) && (!s.buffer || s.buffer === b.id);
        // In-place operations consume the old value and define the new one in the same slot.
        const shared = v.next !== undefined && v.readers.includes(v.next);
        const start = from + (m.incoming[v.from].some((k) => k.id === v.id) ? 0.5 : 0),
          stop = end - (shared ? 0.5 : 0);
        const bar = btn(
          "",
          () => this.select(v.from, b.id),
          "flow-life " + (b.space === "UB" ? "read" : b.space === "L1" ? "write" : "math"),
          active,
        );
        bar.append(node("span", "op-index", number(v.from)));
        bar.title =
          b.name +
          " · " +
          bytes(b.bytes) +
          " · " +
          number(v.from) +
          " → " +
          number(v.last) +
          (v.next !== undefined ? " · Next write " + number(v.next) : "");
        bar.setAttribute("aria-label", bar.title);
        plot(bar, start, stop, m.slots);
        for (const j of v.readers) {
          const mark = node("i", v.next === j ? "update" : "");
          mark.style.left =
            (100 * (m.issues[j] + (v.next === j ? 0.25 : 0.5) - start)) / (stop - start) + "%";
          bar.append(mark);
        }
        lane.append(bar);
        if (active) {
          shown++;
          links.append(this.history(v));
        }
      }
      if (!values.length) lane.append(node("small", "flow-muted", "Unused on this path"));
      const row = chartRow(
        b.name,
        b.space,
        lane,
        values.length ? () => this.select(values[0].from, b.id) : undefined,
      );
      row.title = b.name + " · " + b.dtype + " · " + bytes(b.bytes) + " · " + b.id;
      if (values.some((v) => v.from === i || v.readers.includes(i))) row.classList.add("current");
      chart.append(row);
    }
    if (!m.local.length) links.append(node("p", "flow-muted", "No local allocation to reuse in this block."));
    else if (!shown)
      links.append(node("p", "flow-muted", "Select a value to inspect its readers and next write."));
    this.root.append(
      peaks,
      node(
        "p",
        "flow-muted",
        m.local.length
          ? "Peak live / declared bytes   ·   Bar numbers identify writes. Ticks mark reads. Split cells indicate in-place updates."
          : "Direct GM accesses only. The selected block declares no local buffers. Bars show access sites, not global allocation lifetimes.",
      ),
      m.slots > 36 ? viewport(chart) : box("flow-scroll", chart),
      box("flow-bottom", this.details(), links),
    );
  }
  history(v: ValueLife) {
    const k = this.model.buffers.get(v.id)!;
    const row = box(
      "flow-refs",
      node("b", "", k.name + " · " + k.id),
      this.link(v.from),
      node("span", "", "→"),
      ...v.readers.map((r) => this.link(r)),
    );
    if (!v.readers.length) row.append(node("span", "", "No reader"));
    if (v.next !== undefined) {
      if (v.readers.includes(v.next)) row.append(node("span", "", "In place"));
      else row.append(node("span", "", "Next write"), this.link(v.next));
    }
    return row;
  }
  plan() {
    const m = this.model,
      i = this.state.index,
      chart = this.chart();
    const lanes = [
      "Cube · MTE2",
      "Cube · MTE1",
      "Cube · CUBE",
      "Cube · FIXP",
      "Vector · MTE2",
      "Vector · VECTOR",
      "Vector · MTE3",
    ];
    for (const lane of lanes) {
      if (!m.lanes.includes(lane)) continue;
      const track = box("flow-track plan");
      let count = 0;
      m.f.steps.forEach((s, j) => {
        if (s.role + " · " + s.pipe !== lane) return;
        count++;
        const bar = btn(
          "",
          () => this.select(j),
          "flow-op " + tone(s) + (m.dependencies[i].includes(j) ? " match" : ""),
          i === j,
        );
        bar.append(node("span", "op-index", number(j)));
        bar.title = number(j) + "  " + s.title + " · " + label(s);
        bar.setAttribute("aria-label", bar.title);
        plot(bar, m.issues[j], m.issues[j] + 1, m.slots);
        track.append(bar);
      });
      chart.append(chartRow(lane, String(count), track));
    }
    const peers = m.issues.flatMap((v, j) => (j !== i && v === m.issues[i] ? [j] : []));
    const list = (name: string, arr: number[]) =>
      box(
        "flow-refs",
        node("b", "", name),
        ...arr.map((j) => this.link(j)),
        ...(!arr.length ? [node("span", "", "None")] : []),
      );
    const context = panel(
      "Slot " + (m.issues[i] + 1) + " of " + m.slots,
      list("Predecessors", m.dependencies[i]),
      list("Same slot", peers),
      list("Data users", uniq(m.outgoing[i].flatMap((v) => v.readers))),
      node(
        "p",
        "flow-muted",
        "Concurrent slots indicate opportunities. Synchronization and engine contention may serialize work.",
      ),
    );
    this.root.append(
      m.slots > 36 ? viewport(chart) : box("flow-scroll", chart),
      node(
        "p",
        "flow-muted",
        "Purple indicates handoffs and stores. Outlines mark predecessors, including reuse and lane ordering.",
      ),
      box("flow-bottom", this.details(), context),
    );
  }
  sites() {
    const sites = this.model.f.sites;
    const table = node("table", "mixed-sites"),
      header = node("tr");
    for (const label of ["Channel", "Cube arrive", "Vector wait", "Vector arrive", "Cube wait"])
      header.append(node("th", "", label));
    table.append(header);
    for (const id of uniq(sites.map((s) => s.event)).sort((a, b) => a - b)) {
      const row = node("tr");
      row.append(node("th", "", "Event " + id));
      for (const type of ["Cube arrive", "Vector wait", "Vector arrive", "Cube wait"]) {
        const lines = sites
          .filter((t) => t.event === id && t.role + " " + t.op === type)
          .map((t) => t.pipe + " L" + t.line);
        row.append(node("td", "", lines.join(" · ") || "—"));
      }
      table.append(row);
    }
    this.root.append(
      node(
        "p",
        "flow-note",
        sites.length +
          " static sites in generated Ascend C · Event IDs may be reused across paths. Rows do not establish dynamic pairs or wait costs.",
      ),
      box("flow-scroll", table),
    );
  }
  activity() {
    const cap = this.model.f.activity!,
      core = this.state.core;
    const records = cap.records.filter((r) => r.core.split(".")[0] === core && !r.marker);
    const stop = cap.durationPs!,
      chart = box("flow-chart mixed-chart", tickRow("Time", stop, "ns"));
    const lanes = new Map<string, typeof records>();
    for (const r of records) {
      const lane = r.core.split(".")[1] + " · " + r.pipe;
      if (!lanes.has(lane)) lanes.set(lane, []);
      lanes.get(lane)!.push(r);
    }
    for (const name of [...lanes.keys()].sort()) {
      const track = box("flow-track"),
        items = lanes.get(name)!;
      for (const r of items) {
        const bar = node(
          "span",
          "flow-op " + (r.pipe === "MTE2" ? "read" : r.pipe === "MTE3" ? "write" : "math"),
        );
        bar.title = r.core + " · " + r.pipe + " · " + time(r.begin) + " – " + time(r.end);
        plot(bar, r.begin, r.end, stop);
        track.append(bar);
      }
      chart.append(
        chartRow(name.replace("cubecore", "Cube").replace("veccore", "Vector "), String(items.length), track),
      );
      if (["VECTOR", "CUBE"].includes(items[0].pipe))
        chart.append(
          computeGaps(
            items.map((r) => [r.begin, r.end]),
            stop,
          ),
        );
    }
    this.root.append(
      node(
        "p",
        "flow-note device",
        "PipeTimeline · " +
          (cap.loss ? "Partial capture" : "Coverage unknown") +
          " · Recorded subcores for " +
          core +
          ". No logical block or TIR alignment.",
      ),
      box("flow-scroll", chart),
    );
  }
}
