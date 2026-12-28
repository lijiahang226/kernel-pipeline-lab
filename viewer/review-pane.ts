import type { Limits } from "./performance.ts";
import { node, box, btn, bytes, stat } from "./widgets.ts";
import { findingLabels, type Review, type Destination } from "./review.ts";

import { compareReview, readOperator, type Comparison, type Operator } from "./review-compare.ts";
import { limit } from "./trace.ts";
import { pipelinePane } from "./pipeline-pane.ts";
export type ReviewState = { rates?: Limits; finding: number; trial: number };
export function reviewState(s?: ReviewState): ReviewState {
  return {
    rates: s?.rates,
    finding: s && Number.isInteger(s.finding) ? s.finding : 0,
    trial: s && Number.isInteger(s.trial) ? s.trial : 0,
  };
}
const id = (n: number) => String(n + 1).padStart(2, "0");
const category = (pipe: string) =>
  pipe === "MTE2" || pipe === "MTE1"
    ? "read"
    : pipe === "MTE3" || pipe === "FIXP"
      ? "write"
      : pipe === "VECTOR" || pipe === "CUBE"
        ? "math"
        : "control";
const named = (op: number, r: Review) => {
  const t = r.steps[op];
  return (
    id(op) +
    "  " +
    t.name +
    (t.iteration ? " · iteration " + t.iteration : "") +
    (t.line ? " · L" + t.line : "")
  );
};

function experiment(r: Review, state: ReviewState, go: (d: Destination) => void) {
  const head = box("review-head", node("h2", "", "Buffer rotation"));
  const area = box("rotation", head),
    body = box("rotation-body");
  if (!r.trials.length) {
    area.append(node("p", "flow-muted", "No repeated buffer writes to rotate on this path."));
    return area;
  }
  const choose = node("select");
  choose.setAttribute("aria-label", "Buffer experiment");
  const gains = r.trials.filter((t) => t.end < r.base.slots).length;
  const smaller = r.trials.filter((t) => t.delta < 0 && t.end === r.base.slots).length;
  const summary = [
    gains ? gains + " shorter plans" : "No shorter plan",
    smaller ? smaller + " smaller allocations with the same plan length" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  for (const t of r.trials) {
    const suffix = t.end === r.base.slots ? "unchanged" : t.end + " slots";
    choose.add(
      new Option(
        t.name + " · " + t.space + "   " + t.slots + " → " + (t.slots + t.delta) + "   /   " + suffix,
      ),
    );
  }
  choose.selectedIndex = r.trials[state.trial] ? state.trial : 0;
  head.append(node("span", "flow-muted", r.trials.length + " single-buffer trials   ·   " + summary), choose);
  const draw = () => {
    const t = r.trials[choose.selectedIndex];
    state.trial = choose.selectedIndex;
    const scale = Math.max(r.base.slots, t.end);
    const rows = box("rotation-rows");
    rows.style.minWidth = 152 + scale * 27 + "px";
    function chain(label: string, ops: number[]) {
      const track = box("rotation-track");
      track.style.gridTemplateColumns = "repeat(" + scale + ",minmax(0,1fr))";
      for (const op of ops) {
        const step = r.steps[op],
          target = named(op, r);
        const button = btn(
          id(op),
          () => go({ view: "Plan", op, label: target }),
          "chain-op " + category(step.pipe) + (op === t.focus ? " focus-op" : ""),
        );
        button.setAttribute("aria-label", label + " · " + target);
        button.title = target + " · " + step.pipe;
        track.append(button);
      }
      rows.append(box("rotation-line", node("strong", "", label + "   " + ops.length), track));
    }
    chain("Current", r.base.chain);
    chain("Trial", t.chain);
    const info = box(
      "rotation-info",
      node("b", "", (t.delta === 1 ? "+" : "−") + bytes(t.bytes) + " " + t.space),
      node(
        "span",
        "",
        t.end === r.base.slots
          ? "Same plan length"
          : Math.abs(t.end - r.base.slots) +
              (t.end < r.base.slots ? " fewer logical slots" : " more logical slots"),
      ),
      btn((t.changed ? "First change · " : "Rotation · ") + named(t.focus, r) + " →", () =>
        go({ view: "Buffers", op: t.focus, buffer: t.id, label: t.name }),
      ),
    );
    body.replaceChildren(box("flow-scroll", rows), info);
  };
  choose.onchange = draw;
  draw();
  area.append(
    body,
    box(
      "review-foot",
      node(
        "span",
        "",
        "One longest chain per plan. Each cell opens the original operation. Unit costs exclude hardware latency, capacity limits and alignment.",
      ),
      box(
        "chain-key",
        ...["Load", "Compute", "Store", "Control"].map((text, i) =>
          node("span", ["read", "math", "write", "control"][i], text),
        ),
      ),
    ),
  );
  return area;
}

function differences(c: Comparison) {
  const bar = box("review-diff");
  const line = box("diff-line");
  for (const m of c.metrics) {
    const cell = box("diff-cell");
    const value = (n: number) => n.toLocaleString("en-US") + (m.unit ? " " + m.unit : "");
    cell.append(
      node("span", "", m.name),
      node(
        "strong",
        m.delta < 0 ? "decreased" : m.delta > 0 ? "increased" : "",
        m.delta === 0 ? "Unchanged" : (m.delta > 0 ? "+" : "") + value(m.delta),
      ),
      node("small", "", value(m.baseline) + " → " + value(m.current)),
    );
    line.append(cell);
  }
  bar.append(
    node("div", "flow-muted", "Baseline → Current    ·    " + c.from + " → " + c.to),
    box("flow-scroll", line),
    node(
      "p",
      "flow-muted",
      "Static differences at matched declared inputs. Verify equivalent outputs and operation granularity before interpreting changes. No device time comparison.",
    ),
  );
  return bar;
}
export class Baseline {
  data?: Operator;
  diff?: Comparison;
  set(source: Operator, r: Review, raw: unknown) {
    this.diff = compareReview(source, r, raw);
    this.data = raw as Operator;
  }
}
export function reviewPane(
  r: Review,
  state: ReviewState,
  owner: { baseline: Baseline; model: { f: Operator }; draw: () => void; batch?: unknown },
  go: (d: Destination) => void,
) {
  const root = box("operator-review");
  const scope = box(
    "review-scope",
    node("span", "", r.scope + " · " + r.steps.length + " operations"),
    node("span", "", r.evidence),
  );
  const baseline = owner.baseline;
  const issue = node("p", "review-error");
  issue.setAttribute("role", "alert");
  const picker = node("input");
  picker.type = "file";
  picker.accept = ".json,.html,.htm";
  picker.hidden = true;
  const compare = btn(
    baseline.data ? "Remove baseline" : "Compare baseline…",
    () => {
      if (baseline.data) {
        baseline.data = undefined;
        baseline.diff = undefined;
        owner.draw();
      } else picker.click();
    },
    "border baseline-picker",
  );
  compare.title =
    "Choose a baseline operator JSON or offline HTML. The open report is the current implementation.";
  picker.onchange = async () => {
    const file = picker.files?.[0];
    if (!file) return;
    compare.disabled = true;
    try {
      if (
        file.size > limit ||
        file.size + new TextEncoder().encode(JSON.stringify(owner.model.f)).length > limit
      )
        throw Error("Use up to 64 MiB total.");
      const raw = readOperator(new Uint8Array(await file.arrayBuffer()), file.name);
      if (!root.isConnected) return;
      baseline.set(owner.model.f, r, raw);
      owner.draw();
    } catch (e) {
      issue.textContent = e instanceof Error ? e.message : String(e);
    } finally {
      compare.disabled = false;
      picker.value = "";
    }
  };
  if (!owner.batch) scope.append(picker, compare);
  const stats = box(
    "flow-stats",
    stat("GM reads", bytes(r.input), "Requested input bytes"),
    stat("GM writes", bytes(r.output), "Requested output bytes"),
    stat("Peak live UB", bytes(r.ub.peak), bytes(r.ub.allocated) + " declared per Vector"),
    stat("Longest chain", String(r.base.slots) + " slots", "Unit-cost dependency model"),
  );
  const list = box("review-list"),
    detail = box("review-detail");
  const show = (index: number) => {
    state.finding = index;
    list.querySelectorAll("button").forEach((el, i) => el.setAttribute("aria-pressed", String(i === index)));
    const item = r.checks[index];
    detail.replaceChildren(
      node("h2", "", item.title),
      node("p", "", item.detail),
      node("h3", "", "Scope and limits"),
      node("p", "", item.note),
    );
    const links = box("review-links");
    for (const d of item.links) {
      const text = d.label + " →";
      const k = btn(text, () => go(d));
      k.title = d.op !== undefined ? named(d.op, r) : d.view;
      links.append(k);
    }
    if (item.links.length) detail.append(links);
    const ref = item.links.find((d) => d.op !== undefined && d.view !== "Instructions" && d.view !== "Plan");
    if (ref && ref.op !== undefined) detail.append(node("div", "review-source", named(ref.op, r)));
  };
  for (const [i, item] of r.checks.entries()) {
    const b = btn("", () => show(i), "finding", false);
    b.append(
      node("span", "mark " + item.group.toLowerCase(), findingLabels[item.group]),
      node("span", "", item.title),
      node("strong", "", item.metric),
    );
    list.append(b);
  }
  if (r.checks.length) show(r.checks[state.finding] ? state.finding : 0);
  else
    list.append(
      node(
        "p",
        "flow-muted",
        "No findings for this path. Correctness and performance still need validation.",
      ),
    );
  root.append(scope, issue);
  if (r.pipeline.activity || r.pipeline.instructions) root.append(pipelinePane(r.pipeline, go));
  root.append(
    baseline.diff ? differences(baseline.diff) : stats,
    box("review-split", list, detail),
    experiment(r, state, go),
  );
  return root;
}
