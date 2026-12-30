import { fillBlanks, inputPlan, type InputPlan } from "../collector/input-plan.ts";
import { coreField, read, suggestions, trialControl } from "../collector/shapes.ts";
import type { BoundField } from "../collector/source-pair.ts";
import type { Launch } from "../collector/source.ts";
import type { SourceDraft, InputSource } from "./source-session.ts";
import { loadPreset, presetKey, scalarValues } from "./input-presets.ts";
import type { shapeEditor } from "./shape-editor.ts";
import { node, box, btn } from "./widgets.ts";
import type { Sample } from "../collector/scenarios.ts";

export function inputPanel(
  chip: () => Launch["chip"],
  selectChip: (value: Launch["chip"]) => void,
  editor?: ReturnType<typeof shapeEditor>,
) {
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
  const status = node("span"),
    notice = node("span");
  notice.setAttribute("role", "status");
  const save = btn("Save defaults", saveDefaults);
  save.title =
    "Save the chip and changed scalar inputs in this browser for the same files and kernel. Excludes arrays and batch rows.";
  const forget = btn("Forget", () => {
    try {
      localStorage.removeItem(storageKey!);
      forget.hidden = true;
      notice.textContent = "Removed from this browser";
    } catch {
      notice.textContent = "Browser storage unavailable";
    }
  });
  forget.title = "Remove saved defaults for this kernel. Current inputs stay in place.";
  const fill = btn(
    "Fill all blanks",
    () => {
      for (const [key, seed] of fillBlanks(plan, defaults(), chip(), mixed)) {
        const input = inputs.get(key)!;
        input.value = seed.value;
        input.removeAttribute("aria-invalid");
        sources.set(key, seed.origin);
        manual.delete(key);
        if (autoFields.has(key) && !["Chip", "Derived", "Trial", "Example"].includes(seed.origin))
          edits.add(key);
        else edits.delete(key);
      }
      refresh();
      root.dispatchEvent(new Event("input", { bubbles: true }));
    },
    "border fill-blanks",
  );
  fill.title =
    "Keep entered values. Use source defaults, then estimates and trial values for every empty field.";
  const bar = box("input-presets", status, notice, fill, save, forget);
  const root = box("input-panel", bar, quick, fields, info, more);
  const inputs = new Map<string, HTMLInputElement>(),
    labels = new Map<BoundField, HTMLLabelElement>();
  const autoFields = new Set<string>();
  const sources = new Map<string, string>(),
    edits = new Set<string>(),
    manual = new Set<string>();
  const defaults = () => Object.fromEntries(Array.from(inputs, ([k, e]) => [k, e.value.trim()]));
  let plan: InputPlan, mixed: boolean;
  let storageKey: string | undefined;
  let chosen = "";
  function saveDefaults() {
    if (!storageKey) return;
    const changes = Object.entries(defaults()).filter(
      ([k, v]) =>
        v &&
        (edits.has(k) ||
          (!["Derived", "Chip"].includes(sources.get(k) ?? "") && v !== plan.seeds.get(k)?.value)),
    );
    let values;
    try {
      values = scalarValues(plan.fields, Object.fromEntries(changes));
    } catch (e) {
      notice.textContent = (e as Error).message;
      return;
    }
    try {
      const data = JSON.stringify({ chip: chip(), values });
      if (data.length > 65536) throw Error();
      localStorage.setItem(storageKey, data);
      forget.hidden = false;
      notice.textContent = "Saved in this browser";
    } catch {
      notice.textContent = "Could not save in this browser";
    }
  }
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
          root.dispatchEvent(new Event("input", { bubbles: true }));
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
    const generated = suggestions(plan.fields, defaults(), chip(), mixed, edits);
    for (const [key, input] of inputs)
      if (!edits.has(key)) {
        if (generated.has(key)) {
          input.value = generated.get(key)!;
          const field = plan.fields.find((f) => f.name === key)!;
          sources.set(key, field.host?.tiers ? field.host.origin : coreField.test(key) ? "Chip" : "Derived");
        } else if (sources.get(key) === "Derived" || sources.get(key)?.startsWith("Host table")) {
          input.value = "";
          sources.delete(key);
        }
      }
    const values = defaults();
    for (const f of plan.fields) {
      if (f.kind === "array" && sources.get(f.name) === "Trial" && !edits.has(f.name))
        values[f.name] = inputs.get(f.name)!.value = trialControl(f, values);
    }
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
      const source = sources.get(key) ?? "Saved";
      badge.textContent = !value ? "Required" : manual.has(key) ? "Edited" : source.split(" · ")[0];
      badge.title = source;
      if (f.imported && value !== f.imported.value)
        problems.push(key + " differs from " + f.imported.origin + " (" + f.imported.value + ")");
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
              : a.length !== JSON.parse(generated.get(key)!).length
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
    const total = inputs.size;
    const examples = plan.fields.filter(
      (f) =>
        !manual.has(f.name) &&
        (["Example", "Selected"].includes(sources.get(f.name) ?? "") ||
          (sources.get(f.name) === "Derived" && f.kind === "array")),
    ).length;
    status.textContent =
      `${total - pending.length}/${total} filled` +
      (examples ? " · " + examples + (examples === 1 ? " example" : " examples") : "");
    summary.replaceChildren("More inputs (" + count + ")", node("span", "", summaryBits.join(" · ")));
    fill.hidden = !pending.length;
    const trial = plan.fields
      .filter((f) => sources.get(f.name) === "Trial" && !manual.has(f.name))
      .map((f) => f.name);
    const messages = [...problems];
    if (trial.length) messages.push("Check trial values · " + trial.join(", "));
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
          root.dispatchEvent(new Event("input", { bubbles: true }));
        }),
      );
    info.hidden = !messages.length;
    editor?.refresh();
  }
  function reset(left: InputSource, right?: InputSource, draft?: SourceDraft, restore = true) {
    fields.replaceChildren();
    extra.replaceChildren();
    controls.replaceChildren();
    quick.replaceChildren();
    more.open = false;
    info.hidden = more.hidden = quick.hidden = true;
    labels.clear();
    inputs.clear();
    assumed.clear();
    edits.clear();
    manual.clear();
    sources.clear();
    autoFields.clear();
    chosen = "";
    root.hidden = true;
    plan = inputPlan(left, right);
    storageKey = presetKey(left, right);
    const savedPreset = storageKey ? loadPreset(storageKey, plan.fields) : undefined;
    const local = restore && !draft?.defaults ? savedPreset : undefined;
    save.hidden = !storageKey;
    forget.hidden = !savedPreset;
    notice.textContent = local ? "Using local defaults" : "";
    if (local) selectChip(local.chip);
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
      const remembered = local && Object.hasOwn(local.values, key) ? local.values[key] : undefined;
      input.value = saved ?? remembered ?? seed?.value ?? "";
      input.placeholder =
        f.kind === "array"
          ? "0, 1"
          : f.kind === "text"
            ? "Text"
            : f.kind === "flag"
              ? "0 or 1"
              : f.kind === "float"
                ? "Number"
                : "Integer";
      if (seed && input.value === seed.value) sources.set(key, seed.origin);
      if (
        !seed &&
        saved &&
        draft?.defaults &&
        !draft.edited?.includes(key) &&
        (f.kind !== "array" || saved === trialControl(f, draft.defaults))
      )
        sources.set(key, "Trial");
      if (remembered !== undefined) {
        sources.set(key, "Local");
        edits.add(key);
      } else if (draft?.edited?.includes(key)) {
        edits.add(key);
        manual.add(key);
      } else if (seed && !f.host?.tiers && auto.has(key) && seed.origin !== "Example" && saved === undefined)
        edits.add(key);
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
        plan.fields.length <= 5 ||
        (plan.main.has(key) && fields.childElementCount < 4) ||
        diff ||
        (!input.value && !auto.has(key));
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
  const assumed = new Set<string>();
  function sample(choice: Sample) {
    for (const key of assumed) if (!manual.has(key)) edits.delete(key);
    assumed.clear();
    const suggested = choice.inputs;
    const formatted = Object.fromEntries(
      Object.entries(suggested).map(([key, v]) => [key, Array.isArray(v) ? JSON.stringify(v) : String(v)]),
    );
    const automatic = suggestions(plan.fields, formatted, chip(), mixed);
    for (const f of plan.fields) {
      const key = f.name,
        input = inputs.get(key)!;
      if (!Object.hasOwn(suggested, key) || manual.has(key) || edits.has(key)) continue;
      const same = input.value && JSON.stringify(read(f, input.value)) === JSON.stringify(suggested[key]);
      if (!same) {
        input.value = f.kind === "flag" ? (Number(suggested[key]) ? "True" : "False") : formatted[key];
        sources.set(key, "Trial");
      }
      if (
        (automatic.has(key) && automatic.get(key) !== formatted[key]) ||
        (f.kind === "array" && !automatic.has(key) && formatted[key] !== trialControl(f, formatted))
      ) {
        assumed.add(key);
        edits.add(key);
      }
    }
    refresh();
  }
  return {
    root,
    reset,
    edits,
    defaults,
    sides,
    refresh,
    sample,
    protectedValue: (key: string) => manual.has(key) || sources.get(key) === "Local",
    hasLocal: () => [...sources.values()].includes("Local"),
    field: (key: string) => inputs.get(key),
  };
}
