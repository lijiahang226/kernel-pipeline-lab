import { inputPlan, type InputPlan } from "../collector/input-plan.ts";
import { read, suggestions } from "../collector/shapes.ts";
import type { SourceSide, BoundField } from "../collector/source-pair.ts";
import type { Launch } from "../collector/source.ts";
import type { SourceDraft } from "./source-session.ts";
import type { shapeEditor } from "./shape-editor.ts";
import { node, box, btn } from "./widgets.ts";

export function inputPanel(chip: () => Launch["chip"], editor?: ReturnType<typeof shapeEditor>) {
  const quick = box("input-choices"),
    fields = box("source-fields"),
    extra = box("source-fields"),
    controls = box("source-fields");
  const more = node("details", "input-more"),
    summary = node("summary"),
    controlTitle = node("h3", "", "Control tensors");
  const sub = node(
    "p",
    "hint",
    "Comma-separated integers select the execution path. Derived arrays update with the shape.",
  );
  more.append(summary, extra, controlTitle, sub, controls);
  const info = box("input-info");
  info.setAttribute("role", "status");
  const root = box("input-panel", quick, fields, info, more);
  const inputs = new Map<string, HTMLInputElement>(),
    labels = new Map<BoundField, HTMLLabelElement>();
  const autoFields = new Set<string>();
  const sources = new Map<string, string>(),
    edits = new Set<string>(),
    manual = new Set<string>();
  const defaults = () => Object.fromEntries(Array.from(inputs, ([k, e]) => [k, e.value.trim()]));
  let plan: InputPlan, mixed: boolean;
  let chosen = "";
  function sides(swap: boolean) {
    for (const [f, label] of labels) {
      if (!f.left || !f.right)
        label.firstChild!.textContent = f.name + " · " + (!!f.left !== swap ? "Before" : "After") + " only";
    }
  }
  function choices(values: Record<string, string>) {
    const list = plan.quick(values);
    quick.replaceChildren();
    quick.hidden = !list.length;
    if (!list.length) return;
    const calls = list[0].origin.includes("Call");
    quick.append(
      node(
        "span",
        "",
        calls
          ? "Source calls"
          : (list[0].origin === "Example" ? "Try " : "Allowed ") + Object.keys(list[0].values)[0],
      ),
    );
    const candidateKeys = [...new Set(list.flatMap((c) => Object.keys(c.values)))];
    const preview =
      candidateKeys.find((k) => plan.main.has(k) && list.some((c) => c.values[k] !== list[0].values[k])) ??
      candidateKeys[0];
    for (const choice of list) {
      const pairs = Object.entries(choice.values);
      const active = pairs.every(([k, v]) => values[k] === v);
      const mixed =
        calls &&
        choice.origin === chosen &&
        !active &&
        !list.some((c) => Object.entries(c.values).every(([k, v]) => values[k] === v));
      const line = choice.origin.replace("Call ", "");
      const [key, v] = pairs.find(([k]) => k === preview) ?? pairs[0];
      const apply = btn(
        calls ? line + " · " + key + " " + v : v,
        () => {
          chosen = choice.origin;
          for (const [k, v] of pairs) {
            if (calls && manual.has(k)) continue;
            inputs.get(k)!.value = v;
            manual.delete(k);
            sources.set(k, choice.origin === "Example" ? "Selected" : choice.origin);
            if (autoFields.has(k)) edits.add(k);
            else edits.delete(k);
          }
          refresh();
          quick.querySelectorAll("button")[list.indexOf(choice)]?.focus();
        },
        "border",
        active,
      );
      if (mixed) apply.setAttribute("aria-pressed", "mixed");
      apply.title = pairs.map(([k, v]) => k + " = " + v).join(" · ");
      quick.append(apply);
    }
    if (
      editor &&
      list.length > 1 &&
      !calls &&
      ![...manual].some((k) => /^cutokens$/i.test(k) && /^tokens$/i.test(preview))
    ) {
      const all = btn(
        "Use all " + list.length,
        () => editor.start(list.map((c) => c.values)),
        "flow-link use-batch",
      );
      all.title = "Create a batch using these values";
      quick.append(all);
    }
    if (calls && manual.size)
      quick.append(
        node(
          "span",
          "call-state",
          (quick.querySelector('[aria-pressed="mixed"]') ? "Modified · " : "") + "Keeps edited fields",
        ),
      );
  }
  function refresh() {
    if (!plan || root.hidden) return;
    const generated = suggestions(plan.fields, defaults(), chip(), mixed);
    for (const [key, input] of inputs)
      if (!edits.has(key)) {
        if (generated.has(key)) {
          input.value = generated.get(key)!;
          sources.set(key, /cores|core_num|block_num/i.test(key) ? "Chip" : "Derived");
        } else if (sources.get(key) === "Derived") {
          input.value = "";
          sources.delete(key);
        }
      }
    const values = defaults();
    choices(values);
    const summaryBits: string[] = [],
      pending: string[] = [],
      problems: string[] = [],
      stale: string[] = [];
    let count = 0;
    const get = (re: RegExp) => Number(values[plan.fields.find((f) => re.test(f.name))?.name ?? ""]);
    const seq = get(/^sequences$/i),
      tokens = get(/^tokens$/i),
      pages = get(/^state_pages$/i);
    if (seq > tokens && plan.fields.some((f) => /^cutokens$/i.test(f.name)))
      problems.push("Use at least one token per sequence.");
    if (seq > pages && plan.fields.some((f) => /^slots$/i.test(f.name) && !edits.has(f.name)))
      problems.push("Increase state_pages or enter custom Slots.");
    for (const [f, label] of labels) {
      const key = f.name,
        value = values[key],
        allowed = plan.limits.get(key);
      const badge = label.querySelector("small")!;
      const divisor = plan.multiple(key, values);
      const misaligned = divisor > 1 && Number(value) % divisor !== 0;
      if (misaligned) problems.push(key + " must be a multiple of " + divisor);
      const literal = f.kind === "flag" && /^[01]$/.test(value) ? (value === "1" ? "True" : "False") : value;
      const problem = allowed && !allowed.includes(literal);
      badge.textContent = !value ? "Required" : manual.has(key) ? "Edited" : (sources.get(key) ?? "Saved");
      badge.className =
        !value || problem || misaligned ? "input-attention" : manual.has(key) ? "input-edited" : "";
      if (!value) pending.push(key);
      if (problem && (value || !allowed.length))
        problems.push(
          allowed.length ? key + " expects " + allowed.join(" or ") : "No common choice for " + key,
        );
      if (more.contains(label)) {
        count++;
        if (/^(cores|core_num)$/i.test(key)) summaryBits.push(value + " cores");
        if (/chunk_size$/i.test(key)) summaryBits.push("chunk " + value);
        if (/dtype$/i.test(key)) summaryBits.push(value);
      }
      if (
        f.kind === "array" &&
        edits.has(key) &&
        generated.has(key) &&
        (!/^cutokens$/i.test(key) || seq <= tokens)
      ) {
        try {
          const a = read(f, value) as number[];
          if (
            /^cutokens$/i.test(key)
              ? a.length !== seq + 1 ||
                a[0] !== 0 ||
                a.at(-1) !== tokens ||
                a.some((v, i) => i && v <= a[i - 1])
              : a.length !== seq
          )
            stale.push(key);
        } catch {
          stale.push(key);
        }
      }
    }
    const derived = Array.from(labels.keys()).filter(
      (f) => f.kind === "array" && sources.get(f.name) === "Derived" && !edits.has(f.name),
    );
    if (derived.length && count)
      summaryBits.push(derived.length + " auto " + (derived.length === 1 ? "array" : "arrays"));
    more.hidden = count === 0;
    summary.replaceChildren("More inputs (" + count + ")", node("span", "", summaryBits.join(" · ")));
    const messages = [...problems];
    if (pending.length) messages.unshift("Required · " + pending.join(", "));
    if (stale.length) messages.push("Check " + stale.join(", ") + " against this shape.");
    info.replaceChildren(messages.join(" · "));
    if (stale.length)
      info.append(
        btn("Rebuild arrays", () => {
          for (const key of stale) {
            edits.delete(key);
            manual.delete(key);
          }
          refresh();
        }),
      );
    info.hidden = !messages.length;
    editor?.refresh();
  }
  function reveal() {
    if (!more.hidden) more.open = true;
    inputs.forEach((input) => {
      if (!input.value.trim()) input.setAttribute("aria-invalid", "true");
    });
  }
  function reset(left: SourceSide, right?: SourceSide, draft?: SourceDraft) {
    fields.replaceChildren();
    extra.replaceChildren();
    controls.replaceChildren();
    quick.replaceChildren();
    more.open = false;
    info.hidden = more.hidden = quick.hidden = true;
    labels.clear();
    inputs.clear();
    edits.clear();
    manual.clear();
    sources.clear();
    autoFields.clear();
    chosen = "";
    root.hidden = true;
    plan = inputPlan(left, right);
    mixed = left.file.kernels[left.index ?? 0].mixed;
    const initial = Object.fromEntries(plan.fields.map((f) => [f.name, plan.seeds.get(f.name)?.value ?? ""]));
    const auto = suggestions(plan.fields, initial, chip(), mixed);
    for (const key of auto.keys()) autoFields.add(key);
    const sorted = [...plan.fields].sort(
      (a, b) => Number(/^tokens$/i.test(b.name)) - Number(/^tokens$/i.test(a.name)),
    );
    for (const f of sorted) {
      const key = f.name,
        seed = plan.seeds.get(key);
      const input = node("input");
      input.spellcheck = false;
      input.autocomplete = "off";
      input.setAttribute("aria-label", key);
      const saved = draft?.defaults && Object.hasOwn(draft.defaults, key) ? draft.defaults[key] : undefined;
      input.value = saved ?? seed?.value ?? "";
      input.placeholder =
        f.kind === "array" ? "0, 1" : f.kind === "text" ? "Text" : f.kind === "flag" ? "0 or 1" : "Integer";
      if (seed && input.value === seed.value) sources.set(key, seed.origin);
      if (draft?.edited?.includes(key)) {
        edits.add(key);
        manual.add(key);
      } else if (seed && auto.has(key) && seed.origin !== "Example" && saved === undefined) edits.add(key);
      const label = node("label", "", key);
      const badge = node("small");
      label.append(badge, input);
      const opts = plan.options.get(key)!;
      if (opts.length) {
        const datalist = node("datalist");
        datalist.id = "suggest-" + inputs.size;
        for (const v of opts) datalist.append(new Option(v, v));
        input.setAttribute("list", datalist.id);
        label.append(datalist);
      }
      const diff = plan.differences.get(key);
      if (diff) label.append(node("span", "input-diff", diff));
      input.oninput = () => {
        input.removeAttribute("aria-invalid");
        edits.add(key);
        manual.add(key);
        refresh();
      };
      labels.set(f, label);
      inputs.set(key, input);
      const visible =
        plan.fields.length <= 5 || plan.main.has(key) || diff || (!input.value && !auto.has(key));
      (visible ? fields : f.kind === "array" ? controls : extra).append(label);
    }
    fields.hidden = !fields.childElementCount;
    controlTitle.hidden = sub.hidden = controls.hidden = !controls.childElementCount;
    extra.hidden = !extra.childElementCount;
    root.hidden = !plan.fields.length;
    const first = plan
      .quick(initial)
      .find(
        (c) =>
          c.origin.includes("Call") && Object.entries(c.values).every(([k, v]) => inputs.get(k)?.value === v),
      );
    if (first) {
      chosen = first.origin;
      if (draft?.defaults)
        for (const k of Object.keys(first.values))
          if (!sources.has(k) && !manual.has(k)) sources.set(k, first.origin);
    }
    refresh();
    return plan.fields;
  }
  return { root, reset, edits, defaults, sides, refresh, reveal };
}
