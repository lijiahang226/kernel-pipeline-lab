import { box, btn, node } from "./widgets.ts";

export function matchShape(label: string, query: string, index: number) {
  if (/^#\d+$/.test(query)) return Number(query.slice(1)) === index + 1;
  const normalized = label.toLowerCase();
  const exact = query.match(/^(?:([\w.]+)\s*=\s*)?(-?\d+)$/);
  if (!exact) return normalized.includes(query);
  return normalized.split(" · ").some((field) => {
    const [key, value] = field.split("=");
    return (
      (!exact[1] || key === exact[1]) &&
      (value === exact[2] || (value?.startsWith("[") && value.slice(1, -1).split(",").includes(exact[2])))
    );
  });
}
export function finder(
  title: string,
  labels: string[],
  select: (index: number) => void,
  current: () => number,
  kind: "shape" | "operation" = "operation",
) {
  const input = node("input");
  input.type = "search";
  input.placeholder = title;
  input.setAttribute("aria-label", title);
  input.title = "Enter a number or text. Enter finds the next match. Shift + Enter goes back.";
  if (kind === "shape") {
    input.placeholder = "Value or #row";
    input.title = "Find a value or field=value. Use #3 for row 3. Enter cycles matches.";
  }
  const status = node("span");
  status.setAttribute("aria-live", "polite");
  const matches = () => {
    const q = input.value.trim().toLowerCase().replace(/\s+/g, " ");
    const numeric = /^#?\d+$/.test(q);
    return labels.flatMap((s, i) => {
      if (!s) return [];
      if (kind === "shape") return matchShape(s, q, i) ? [i] : [];
      if (/^(before|after) #\d+$/.test(q))
        return s.toLowerCase().replace(/\s+/g, " ").split(" · ")[0] === q ? [i] : [];
      if (!numeric) return s.toLowerCase().replace(/\s+/g, " ").includes(q) ? [i] : [];
      const id = s.match(/^(?:(?:Before|After)\s+)?#(\d+)/)?.[1];
      return Number(id ?? i + 1) === Number(q.replace("#", "")) ? [i] : [];
    });
  };
  const advance = (reverse: boolean) => {
    const indices = matches();
    if (!indices.length) return;
    const here = current();
    if (reverse) indices.reverse();
    select(indices.find((i) => (reverse ? i < here : i > here)) ?? indices[0]);
  };
  input.oninput = () => {
    status.textContent = input.value ? String(matches().length) : "";
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      advance(e.shiftKey);
    }
  };
  const buttons = [true, false].map((back) => {
    const button = btn(back ? "‹" : "›", () => advance(back), "find-step");
    button.setAttribute(
      "aria-label",
      (back ? "Previous " : "Next ") + title.toLowerCase().replace("find ", ""),
    );
    return button;
  });
  return box("find-control", input, status, ...buttons);
}

export function viewport(chart: HTMLElement, scale?: HTMLSelectElement) {
  const scroll = box("flow-scroll", chart);
  const pan = node("input");
  pan.type = "range";
  pan.min = "0";
  pan.max = "1000";
  pan.value = "0";
  pan.setAttribute("aria-label", "Timeline position");
  const zoom = scale ?? node("select");
  if (!scale) {
    zoom.setAttribute("aria-label", "Chart scale");
    for (const [text, value] of [
      ["Fit", "0"],
      ["50%", "0.5"],
      ["100%", "1"],
      ["200%", "2"],
    ])
      zoom.add(new Option(text, value));
    zoom.value = "1";
  }
  const controls = box("chart-nav", ...(scale ? [] : [zoom]), pan);
  const base = parseFloat(chart.style.minWidth) || 880;
  const max = () => Math.max(0, scroll.scrollWidth - scroll.clientWidth);
  const position = () => {
    const width = max();
    controls.hidden = !!scale && !width;
    pan.disabled = !width;
    pan.value = String(width ? (scroll.scrollLeft * 1000) / width : 0);
  };
  const resize = () => {
    const ratio = scroll.scrollLeft / Math.max(1, max());
    const factor = Number(zoom.value);
    const width = scale
      ? Math.max(scroll.clientWidth, base) * factor
      : Math.max(scroll.clientWidth, base * factor);
    chart.style.minWidth = Math.max(760, width) + "px";
    const active = chart.querySelector<HTMLElement>('button[aria-pressed="true"]');
    scroll.scrollLeft = ratio * max();
    if (active)
      scroll.scrollLeft +=
        active.getBoundingClientRect().left -
        scroll.getBoundingClientRect().left +
        (active.offsetWidth -
          scroll.clientWidth -
          (chart.querySelector<HTMLElement>(".flow-label")?.offsetWidth ?? 0)) /
          2;
    position();
  };
  zoom.onchange = resize;
  pan.oninput = () => {
    scroll.scrollLeft = (Number(pan.value) * max()) / 1000;
  };
  scroll.onscroll = position;
  const observer = new ResizeObserver(() => {
    if (!scroll.isConnected) {
      observer.disconnect();
      return;
    }
    if (scale || zoom.value === "0") resize();
    else position();
  });
  observer.observe(scroll);
  return box("chart-frame", controls, scroll);
}
