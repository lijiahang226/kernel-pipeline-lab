import type { Tir } from "./tir.ts";
import { analyzeVector, units } from "./vector.ts";
import { box, btn, bytes, node, plot } from "./widgets.ts";
import { finder } from "./navigation.ts";

export type VectorFocus = { vectorLane?: number; instruction?: number };
const num = (i: number) => "#" + (i + 1);
export function vectorButton(f: Tir, k: number, state: VectorFocus = {}, side = "") {
  const action = f.steps[k],
    programs = action.programs!;
  return btn(
    "Vector instructions",
    () => {
      const d = node("dialog", "vi");
      d.setAttribute("aria-label", "Vector instructions");
      const title = box(
        "vi-title",
        node("h2", "", "Vector instructions"),
        node(
          "span",
          "",
          [
            side,
            "Op " + num(k),
            "L" + action.line,
            "Block " + f.block,
            action.path === "Block " + f.block ? "" : action.path,
            f.file,
          ]
            .filter(Boolean)
            .join("  /  "),
        ),
      );
      const panel = box("vi-panel");
      const lane = node("select");
      lane.setAttribute("aria-label", "Vector subcore");
      action.vectors!.forEach((sid, i) => lane.add(new Option("Vector " + sid, String(i))));
      lane.selectedIndex = action.vectors!.includes(state.vectorLane!)
        ? action.vectors!.indexOf(state.vectorLane!)
        : 0;
      const close = btn("Close", () => d.close(), "vi-close");
      d.append(box("vi-header", title, lane, close), panel);
      const draw = () => {
        const p = f.source!.programs![programs[lane.selectedIndex]];
        const m = analyzeVector(p),
          { code, slots, stop, deps, users } = m;
        const names = new Map(f.buffers.map((b) => [b.id, b.name]));
        const label = (i: number) => num(i) + "  " + code[i].op;
        const range = (i: number) => {
          const t = code[i];
          return t.ub
            ? names.get(t.ub)! +
                (t.offset === undefined
                  ? " · range unknown"
                  : " [" + t.offset + ", " + (t.offset + t.span!) + ") B")
            : (t.out ?? "");
        };
        const lanes = (i: number) => {
          const t = code[i];
          return t.lanes ? (t.active === -1 ? "?" : (t.active ?? t.lanes)) + " / " + t.lanes : "—";
        };
        const location = (i: number) => "L" + code[i].line + (code[i].path ? " · " + code[i].path : "");
        const summary = (i: number) =>
          [label(i), range(i), location(i), "Slot " + (slots[i] + 1)].filter(Boolean).join(" · ");
        const mark = (name: string, text: string) =>
          box("vi-stat", node("span", "", name), node("strong", "", text));
        const metrics = box(
          "vi-metrics",
          mark(p.dialect + (p.dialect === "Parallel" ? " operations" : " instructions"), String(code.length)),
          mark("Issue slots", String(stop)),
          mark("UB read", m.unknownRead ? "Unknown" : bytes(m.read)),
          mark("UB written", m.unknownWrite ? "Unknown" : bytes(m.write)),
          mark(
            "Active math lanes",
            m.unknownMasks ? "Unknown" : m.lanes ? ((100 * m.active) / m.lanes).toFixed(1) + "%" : "—",
          ),
          mark("Peak live values", String(m.peak)),
        );
        const first = code.findIndex(
          (t) => t.unit === "Math" || t.unit === "Reduce" || t.unit === "Convert" || t.unit === "Shuffle",
        );
        let current =
          Number.isInteger(state.instruction) && code[state.instruction!]
            ? state.instruction!
            : first >= 0
              ? first
              : code.findIndex((t) => t.unit === "Store");
        if (current < 0) current = 0;
        const map = box("vi-map"),
          detail = box("vi-detail");
        detail.setAttribute("aria-live", "polite");
        const scale = node("select");
        scale.setAttribute("aria-label", "Vector scale");
        ["Auto", "2×", "4×", "8×", "16×"].forEach((s, j) => scale.add(new Option(s, String(2 ** j))));
        const timeline = box("vi-time"),
          scroll = box("vi-scroll", timeline);
        const ticks = box("vi-ticks");
        const row = (name: string, track: HTMLElement) => box("vi-row", node("span", "vi-unit", name), track);
        timeline.append(row("Slot", ticks));
        const tracks = new Map<string, HTMLElement>();
        for (const unit of units) {
          if (!code.some((t) => t.unit === unit)) continue;
          const track = box("vi-track");
          tracks.set(unit, track);
          timeline.append(row(unit, track));
        }
        const bars = code.map((t, i) => {
          const bar = btn("", () => choose(i), "vi-bar", false);
          bar.dataset.unit = t.unit;
          bar.title = summary(i);
          bar.setAttribute("aria-label", bar.title);
          bar.append(node("span", "", num(i) + " " + t.op), node("small", "", num(i)));
          plot(bar, slots[i], slots[i] + 1, stop);
          tracks.get(t.unit)!.append(bar);
          return bar;
        });
        const list = box("vi-list");
        const table = node("table"),
          head = table.createTHead().insertRow();
        for (const h of [
          "ID",
          "Operation",
          "Result / UB bytes",
          "Active / lanes",
          "Slot",
          "Live through",
          "Python",
        ])
          head.append(node("th", "", h));
        const body = table.createTBody();
        const rows = code.map((t, i) => {
          const tr = body.insertRow(),
            button = btn(t.op, () => choose(i), "vi-op");
          tr.insertCell().textContent = num(i);
          tr.insertCell().append(button);
          for (const v of [
            range(i) || "—",
            lanes(i),
            String(slots[i] + 1),
            ["Store", "Fence"].includes(t.unit) ? "—" : String(m.ends[i] + 1),
            location(i),
          ])
            tr.insertCell().textContent = v;
          tr.onclick = (e) => {
            if (e.target !== button) choose(i);
          };
          return tr;
        });
        list.append(table);
        function center() {
          const bar = bars[current];
          const bounds = bar.getBoundingClientRect(),
            clip = scroll.getBoundingClientRect();
          const edge = timeline.querySelector(".vi-unit")!.getBoundingClientRect().width;
          if (bounds.left < clip.left + edge || bounds.right > clip.right)
            scroll.scrollLeft += bounds.left - clip.left + (bounds.width - clip.width - edge) / 2;
          const r = rows[current],
            h = table.tHead!.offsetHeight;
          if (
            r.offsetTop < list.scrollTop + h ||
            r.offsetTop + r.offsetHeight > list.scrollTop + list.clientHeight
          )
            list.scrollTop = Math.max(0, r.offsetTop - h - 2 * r.offsetHeight);
        }
        function resize() {
          const mobile = d.clientWidth < 760;
          const width =
            Math.max(scroll.clientWidth, stop <= 18 ? stop * 99 + (mobile ? 62 : 84) : stop * 9) *
            Number(scale.value);
          timeline.style.width = Math.min(width, Math.max(scroll.clientWidth, stop * 160)) + "px";
          const step = Math.max(1, Math.ceil((39 * stop) / Math.max(1, ticks.clientWidth)));
          ticks.replaceChildren();
          for (let i = 0; i < stop; i += step) {
            const t = node("span", "", String(i + 1));
            t.style.left = ((i + 0.5) * 100) / stop + "%";
            ticks.append(t);
          }
          timeline.style.setProperty("--vi-step", 100 / stop + "%");
          center();
        }
        function choose(i: number) {
          current = i;
          state.instruction = i;
          state.vectorLane = action.vectors![lane.selectedIndex];
          const t = code[i],
            parents = [...deps[i].keys()].sort((a, b) => a - b);
          const card = (j: number, kind: string) => {
            const b = btn("", () => choose(j), "vi-node", j === i);
            const t = code[j];
            const role = kind === "Value" ? (t.unit === "Mask" ? "Mask" : t.unit) : kind;
            b.append(
              node("strong", "", label(j)),
              node("span", "", [role, t.out, "L" + t.line].filter(Boolean).join(" · ")),
            );
            b.title = summary(j);
            return b;
          };
          const branch = (ids: number[], left: boolean) => {
            const section = box("vi-branch", node("b", "", (left ? "Inputs" : "Users") + " · " + ids.length));
            const links = box("vi-edges");
            for (const j of ids) links.append(card(j, (left ? deps[i].get(j) : deps[j].get(i))!));
            if (!ids.length)
              links.append(
                node(
                  "span",
                  "vi-empty",
                  left
                    ? t.unit === "Load"
                      ? "UB source"
                      : "No inputs"
                    : t.unit === "Store"
                      ? "UB output"
                      : "No users",
                ),
              );
            section.append(links);
            return section;
          };
          map.replaceChildren(
            branch(parents, true),
            node("span", "vi-arrow", "→"),
            box("vi-focus", node("b", "", "Selected"), card(i, t.unit)),
            node("span", "vi-arrow", "→"),
            branch(users[i], false),
          );
          detail.replaceChildren(
            node("strong", "", label(i)),
            node(
              "span",
              "",
              [
                range(i),
                t.bytes !== undefined ? bytes(t.bytes) + " requested" : "",
                location(i),
                "Slot " + (slots[i] + 1),
                "Lanes " + lanes(i),
              ]
                .filter(Boolean)
                .join("  ·  "),
            ),
          );
          const adjacent = new Set([...parents, ...users[i]]);
          bars.forEach((b, j) => {
            b.setAttribute("aria-pressed", String(j === i));
            b.classList.toggle("vi-adj", adjacent.has(j));
            rows[j].classList.toggle("vi-current", i === j);
            rows[j].classList.toggle("vi-adj", adjacent.has(j));
          });
          center();
        }
        const find = finder(
          "Find instruction",
          code.map((_, i) => summary(i)),
          choose,
          () => current,
        );
        const graph = box(
          "vi-graph",
          box("vi-section", node("h3", "", "Dataflow"), node("span", "", "Direct dependencies")),
          map,
        );
        const pipe = box(
          "vi-pipe",
          box("vi-section", node("h3", "", "Pipeline"), node("span", "", "Logical slots"), scale),
          scroll,
        );
        const views = [
          graph,
          pipe,
          box("vi-ledger", box("vi-section", node("h3", "", "Instructions"), find), list),
        ];
        const tabs = box("vi-tabs");
        const switchTab = (i: number) => {
          views.forEach((v, j) => {
            v.classList.toggle("vi-open", i === j);
            tabs.children[j].setAttribute("aria-pressed", String(i === j));
          });
          resize();
        };
        ["Dataflow", "Pipeline", "Instructions"].forEach((name, i) =>
          tabs.append(btn(name, () => switchTab(i), "flow-tab", i === 0)),
        );
        const notes = node(
          "p",
          "vi-note",
          "Source estimate · One operation per track per slot. Hardware timing is unknown." +
            (p.note ? "  " + p.note + "." : ""),
        );
        const compact = btn(
          p.dialect + " · " + code.length + " operations · " + stop + " slots",
          () => {
            const show = metrics.classList.toggle("vi-expanded");
            compact.setAttribute("aria-expanded", String(show));
          },
          "vi-summary",
        );
        compact.setAttribute("aria-expanded", "false");
        panel.replaceChildren(compact, metrics, notes, detail, tabs, ...views);
        scale.onchange = resize;
        choose(current);
        switchTab(0);
        const observer = new ResizeObserver(() => {
          if (!panel.contains(scroll) || !d.open) observer.disconnect();
          else resize();
        });
        observer.observe(scroll);
        d.addEventListener("close", () => observer.disconnect(), { once: true });
        d.onkeydown = (e) => {
          e.stopPropagation();
          if (e.key === "Escape") {
            e.preventDefault();
            d.close();
            return;
          }
          if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            choose((current + (e.key === "ArrowRight" ? 1 : code.length - 1)) % code.length);
          }
        };
      };
      lane.onchange = () => {
        state.instruction = undefined;
        draw();
      };
      d.onclose = () => d.remove();
      document.body.append(d);
      d.showModal();
      draw();
    },
    "vi-trigger",
  );
}
