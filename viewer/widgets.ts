import { ns } from "../collector/pipe.ts";
import { internalGaps, duration, union } from "./analysis.ts";
import type { Span } from "./trace.ts";
const bytes = (n: number) => n.toLocaleString("en-US") + " B";
const time = (t: number) => ns(t) + " ns";
function node<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") {
  const n = document.createElement(tag);
  n.className = cls;
  n.textContent = text;
  return n;
}
function box(cls: string, ...items: Node[]) {
  const n = node("div", cls);
  n.append(...items);
  return n;
}
function btn(text: string, doIt: () => void, cls = "flow-link", pressed?: boolean) {
  const n = node("button", cls, text);
  n.type = "button";
  n.onclick = doIt;
  if (pressed !== undefined) n.setAttribute("aria-pressed", String(pressed));
  return n;
}
function plot(n: HTMLElement, a: number, b: number, stop: number) {
  n.style.left = (100 * a) / stop + "%";
  n.style.width = (100 * (b - a)) / stop + "%";
}
function stat(label: string, v: string, sub: string) {
  return box("flow-stat", node("span", "", label), node("strong", "", v), node("span", "", sub));
}
function rule(name: string, detail: string) {
  return box("flow-rule", node("b", "", name), node("span", "", detail));
}
function chartRow(name: string, info: string, canvas: HTMLElement, action?: () => void) {
  const head = action ? btn(name, action, "flow-label") : node("div", "flow-label", name);
  if (info) head.append(node("small", "", info));
  return box("flow-lane", head, canvas);
}
export function computeGaps(spans: Span[], stop: number) {
  const gaps = internalGaps(union(spans));
  const track = box("flow-track compute-gaps");
  for (const [a, b] of gaps) {
    const mark = node("span");
    plot(mark, a, b, stop);
    mark.title = time(a) + " – " + time(b) + " · " + time(b - a) + " between recorded compute intervals";
    track.append(mark);
  }
  return chartRow("Gaps", gaps.length + " · " + time(duration(gaps)), track);
}
function tickRow(name: string, stop: number, unit: string, formatTime = ns, divisions = 8) {
  const row = box("flow-ticks");
  const timed = unit === "ns" || unit === "µs";
  const count = timed ? divisions : Math.ceil(stop / Math.ceil(stop / 8));
  for (let i = 0; i <= count; i++) {
    const x = timed ? Math.round((i * stop) / count) : Math.min(stop, i * Math.ceil(stop / 8));
    if (!timed && i === count - 1 && x > 0 && stop - x < stop / 20) continue;
    const v = node("span", "", timed ? formatTime(x) : String(x));
    v.style.left = (100 * x) / stop + "%";
    row.append(v);
  }
  return chartRow(name, unit, row);
}
function panel(title: string, ...items: Node[]) {
  return box("flow-section", node("h2", "", title), ...items);
}
export { node, box, btn, plot, stat, rule, chartRow, tickRow, panel, bytes, time };
