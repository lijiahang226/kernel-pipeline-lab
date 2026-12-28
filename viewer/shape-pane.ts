import { finder } from "./navigation.ts";
import type { Batch } from "../collector/shapes.ts";
import { overview, summarizeBatch, type SummaryRow } from "./shape-batch.ts";
import { value, relative, metricLabel, pairValue } from "./compare-pane.ts";
import { node, box, btn } from "./widgets.ts";
import type { Rates } from "./estimate.ts";

export class ShapeView {
  data: Batch;
  select: (index: number) => void;
  private group = "Overview";
  private compact = false;
  private summary?: ReturnType<typeof summarizeBatch>;
  private scroll = box("flow-scroll batch-scroll");
  private layout = new ResizeObserver(() => {
    if (this.scroll.isConnected) this.revealSelection();
    else this.layout.disconnect();
  });
  private root = box("batch");
  constructor(data: Batch, select: (index: number) => void) {
    this.data = data;
    this.scroll.onscroll = () => this.scroll.classList.toggle("more-above", this.scroll.scrollTop > 1);
    this.select = (i) => {
      const left = this.scroll.scrollLeft;
      const active = this.root.contains(document.activeElement)
        ? (document.activeElement as HTMLElement)
        : null;
      select(i);
      if (active?.closest(".find-control")) active.focus({ preventScroll: true });
      else this.root.querySelector<HTMLElement>(".selected .batch-choice")?.focus({ preventScroll: true });
      this.scroll.scrollLeft = left;
    };
  }

  private revealSelection() {
    requestAnimationFrame(() => {
      if (!this.scroll.isConnected) return;
      const selected = this.scroll.querySelector("tbody tr.selected");
      if (!selected) return;
      const { top, bottom } = selected.getBoundingClientRect();
      const bounds = this.scroll.getBoundingClientRect();
      const min = bounds.top + (this.scroll.querySelector("thead")?.getBoundingClientRect().height ?? 0) + 1;
      const max = bounds.top + this.scroll.clientHeight - 1;
      if (top < min) this.scroll.scrollTop -= min - top;
      else if (bottom > max) this.scroll.scrollTop += bottom - max;
    });
  }
  draw(rates: Rates | undefined) {
    this.layout.observe(this.scroll);
    const previous = this.summary;
    if (!this.summary || JSON.stringify(this.summary.timing) !== JSON.stringify(rates))
      this.summary = summarizeBatch(this.data, rates);
    const { rows } = this.summary;
    const selected = rows[this.data.index];
    const caption = node("div", "batch-caption");
    caption.append(node("b", "", "Shape " + (this.data.index + 1)), node("span", "", selected.label));
    if ("flags" in selected && selected.flags.length)
      caption.append(node("span", "signal", selected.flags.join(" · ")));

    if (previous === this.summary && this.root.childElementCount) {
      for (const row of this.scroll.querySelectorAll<HTMLTableRowElement>("tbody tr:not(.batch-error)")) {
        const active = row.sectionRowIndex === this.data.index;
        row.classList.toggle("selected", active);
        row.querySelector("button")?.setAttribute("aria-pressed", String(active));
      }
      this.root.querySelector(".batch-caption")!.replaceWith(caption);
      this.revealSelection();
      return this.root;
    }
    const metrics = rows.flatMap((row) => ("metrics" in row ? row.metrics : []));
    const sections = [...new Set(metrics.map((m) => m.section))];
    const group = node("select");
    group.setAttribute("aria-label", "Metric group");
    for (const option of ["Overview", ...sections, "All metrics"]) group.add(new Option(option, option));
    group.value = this.group;
    const compact = node("input");
    compact.type = "checkbox";
    compact.checked = this.compact;
    const label = node("label", "batch-toggle");
    label.append(compact, "Deltas only");
    const count = rows.filter((r) => "metrics" in r).length;
    const flagged = rows.filter((r) => "flags" in r && r.flags.length).length;
    const head = box(
      "batch-head",
      node("h2", "", rows.length + (rows.length === 1 ? " shape" : " shapes")),
      node(
        "span",
        "",
        count === rows.length
          ? flagged
            ? "△ " + flagged + (flagged === 1 ? " observation row" : " observation rows")
            : "Select a row to view its pipeline"
          : count + " ready · " + (rows.length - count) + " failed",
      ),
      ...(rows.length > 6
        ? [
            finder(
              "Find shape",
              rows.map((r) => ("error" in r ? "" : r.label)),
              (i) => this.select(i),
              () => this.data.index,
              "shape",
            ),
          ]
        : []),
      label,
      group,
    );
    const varying = this.data.columns.filter(
      (k) => new Set(rows.flatMap((r) => ("inputs" in r ? [JSON.stringify(r.inputs[k])] : []))).size > 1,
    );
    const render = () => {
      const names =
        this.group === "Overview"
          ? overview.filter((name) => metrics.some((m) => m.name === name))
          : [
              ...new Set(
                metrics
                  .filter((m) => this.group === "All metrics" || m.section === this.group)
                  .map((m) => m.name),
              ),
            ];
      const table = node("table", "batch-table");
      const tr = table.createTHead().insertRow();
      for (const name of ["Shape", ...names]) tr.append(node("th", "", metricLabel(name)));
      const body = table.createTBody();
      const append = (row: SummaryRow, i: number) => {
        const line = body.insertRow();
        const heading = node("th");
        heading.scope = "row";
        line.append(heading);
        const name = i + 1 + "   " + row.label;
        if ("error" in row) {
          heading.textContent = name;
          heading.title = name;
          const cell = line.insertCell();
          cell.colSpan = names.length;
          cell.textContent = row.error;
          line.className = "batch-error";
          return;
        }
        const dimensions = varying.length ? varying : this.data.columns;
        const short = dimensions.map((key) => key + "=" + JSON.stringify(row.inputs[key])).join(" · ");
        const button = btn(
          (row.flags.length ? "△" : "") + (i + 1) + " " + short,
          () => this.select(i),
          "batch-choice",
          i === this.data.index,
        );
        button.title = [row.label, ...row.flags].join("\n");
        button.setAttribute("aria-label", [name, ...row.flags].join(" · "));
        heading.append(button);
        line.onclick = (e) => {
          if (e.target !== button) this.select(i);
        };
        if (i === this.data.index) line.className = "selected";
        for (const name of names) {
          const cell = line.insertCell();
          const m = row.metrics.find((v) => v.name === name);
          if (!m) {
            cell.textContent = "—";
            continue;
          }
          const pair = pairValue(m, row.metrics);
          if (name === "Peak live UB") {
            cell.classList.add("inspectable");
            cell.onclick = (e) => {
              e.stopPropagation();
              this.select(i);
              requestAnimationFrame(() =>
                this.root.closest(".pair-pane")?.querySelector<HTMLButtonElement>(".inspect-ub")?.click(),
              );
            };
          }
          const delta =
            m.name === "Active groups"
              ? "Δ " + value(m, "delta")
              : value(m, "delta") + (m.changePct === null ? "" : "  /  " + relative(m));
          cell.title =
            (name === "Peak live UB" ? "Inspect buffers · " : "") + name + "   " + pair + "   ·   " + delta;
          if (!this.compact) cell.append(node("span", "", pair));
          cell.append(node(this.compact ? "span" : "small", "", delta));
        }
      };
      rows.forEach(append);
      const top = this.scroll.scrollTop,
        left = this.scroll.scrollLeft;
      this.scroll.replaceChildren(table);
      this.revealSelection();
      this.scroll.scrollTo(left, top);
    };
    group.onchange = () => {
      this.group = group.value;
      render();
      this.scroll.scrollLeft = 0;
    };
    compact.onchange = () => {
      this.compact = compact.checked;
      render();
    };
    const top = this.scroll.scrollTop,
      left = this.scroll.scrollLeft;
    this.root.replaceChildren(head, this.scroll, caption);
    render();
    this.scroll.scrollTo(left, top);
    return this.root;
  }
}
