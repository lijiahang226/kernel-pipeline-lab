import { chips } from "../collector/source.ts";
import { chipLabel, hasSpecs, profile } from "../collector/source-settings.ts";
import { InputIssue, rowInputs, type Batch, type ShapeSheet } from "../collector/shapes.ts";
import { SourceIssue } from "../collector/python.ts";
import { shapeEditor } from "./shape-editor.ts";
import type { BoundField } from "../collector/source-pair.ts";
import { analyzeDraft, type SourceDraft, type InputSource } from "./source-session.ts";
import type { Tir } from "./tir.ts";
import { node, box, btn } from "./widgets.ts";

import { inputPanel } from "./input-panel.ts";
import { hasEngineScopes } from "../collector/structure.ts";
import { showStructure } from "./structure-pane.ts";
import { showCross } from "./cross-pane.ts";
import { inputModules, withInputContext } from "../collector/input-context.ts";
import { inspectPython } from "../collector/python.ts";
import { crossBundle } from "../collector/cross-input.ts";
import { scenarioPicker } from "./scenario-picker.ts";
function fieldLabel(name: string, c: HTMLInputElement | HTMLSelectElement) {
  const label = node("label", "", name);
  c.setAttribute("aria-label", name);
  label.append(c);
  return label;
}
export function sourceForm(
  root: HTMLElement,
  draft: SourceDraft,
  readSource: (file: File) => Promise<InputSource>,
  reopen: (draft: SourceDraft) => void,
  install: (report: Tir, d: SourceDraft, baseline?: Tir, batch?: Batch) => void,
) {
  const { file, name, other } = draft;
  let swap = draft.swap ?? false;
  const second = node("select");
  const pick = node("select"),
    chip = node("select"),
    block = node("input");
  for (const k of file.kernels) pick.add(new Option(k.name + "  ·  L" + file.line(k.entry)));
  pick.selectedIndex = draft.index ?? 0;
  const current = () => file.kernels[pick.selectedIndex];
  if (other) {
    for (const k of other.file.kernels) second.add(new Option(k.name + "  ·  L" + other.file.line(k.entry)));
    if (draft.index === undefined)
      pick.selectedIndex = Math.max(
        0,
        file.kernels.findIndex((k) => other.file.kernels.some((t) => t.name === k.name)),
      );
    second.selectedIndex =
      other.index ??
      Math.max(
        0,
        other.file.kernels.findIndex((k) => k.name === current().name),
      );
  }
  for (const t of chips) chip.add(new Option(chipLabel(t), t));
  chip.value = draft.launch?.chip ?? chips[0];
  const preview = box("chip-preview");
  preview.setAttribute("aria-live", "polite");
  function showPreset() {
    const { cube, vector, hbm } = profile(chip.value);
    preview.replaceChildren(
      node("span", "", hasSpecs(chip.value) ? "Device peaks" : "Illustrative rates"),
      node("span", "", "Cube BF16/FP16 " + cube + " TFLOP/s"),
      node("span", "", "Vector FP32 " + vector + " TFLOP/s"),
      node("span", "", "HBM " + hbm / 1000 + " TB/s"),
    );
  }
  showPreset();
  block.value = String(draft.launch?.block ?? 0);
  block.type = "number";
  block.required = true;
  block.min = "0";
  const form = node("form", "source-form"),
    err = node("div", "source-error");
  const structural = box("structure-choice");
  err.setAttribute("role", "alert");
  const action = other ? "Compare pipelines" : "Generate views";
  const run = node("button", "primary", action);
  run.type = "submit";
  const resolve = (sheet: ShapeSheet, i: number) =>
    rowInputs(bound, defaults(), edits, sheet, i, chips[chip.selectedIndex], current().mixed);
  const editor = other ? shapeEditor(run, resolve) : undefined;
  const note = node(
    "p",
    "hint",
    other
      ? "Both versions use the same shape, chip and block. Check examples against your workload."
      : "Timing is estimated from source and chip settings.",
  );
  const panel = inputPanel(
    () => chips[chip.selectedIndex],
    (value) => {
      chip.value = value;
      showPreset();
    },
    editor,
  );
  const { edits, defaults } = panel;
  const header = box("source-pair");
  const sideName = (left: boolean) => (left !== swap ? "Before" : "After");
  let pending = 0;
  async function replace(f: File, left: boolean) {
    const id = ++pending;
    try {
      const replacement = await readSource(f);
      if (id !== pending || !form.isConnected || !form.closest("dialog")?.open) return;
      const keep = left ? other?.file.kernels[second.selectedIndex] : current();
      const match = replacement.file.kernels.findIndex((k) => k.name === keep?.name);
      const first = left
        ? { ...replacement, index: Math.max(match, 0) }
        : {
            name,
            file,
            id: draft.id,
            revision: draft.revision,
            ref: draft.ref,
            digest: draft.digest,
            index: pick.selectedIndex,
          };
      const next = left
        ? other && { ...other, index: second.selectedIndex }
        : { ...replacement, index: Math.max(match, 0) };
      const sheet = editor?.sheet;
      const keys = new Set(
        [...first.file.kernels[first.index].fields, ...(next?.file.kernels[next.index].fields ?? [])].map(
          (k) => k.name,
        ),
      );
      if (sheet && sheet.columns.some((k) => !keys.has(k)))
        throw Error(
          "The new kernel is missing a batch column. Remove the column or switch to Single shape first.",
        );
      reopen({
        ...first,
        other: next,
        swap,
        launch: { chip: chips[chip.selectedIndex], block: block.valueAsNumber, inputs: {} },
        edited: [...edits],
        defaults: defaults(),
        sheet,
      });
    } catch (e) {
      if (id === pending) {
        err.textContent = (e as Error).message;
        err.scrollIntoView({ block: "nearest" });
      }
    }
  }
  const browse = (label: string, left: boolean) =>
    btn(
      label,
      () => {
        const input = node("input");
        input.type = "file";
        input.accept = ".py";
        input.onchange = () => {
          if (input.files?.[0]) void replace(input.files[0], left);
        };
        input.click();
      },
      "flow-link",
    );
  function sides() {
    if (!other) return;
    const left = fieldLabel(sideName(true) + " · A · " + name + " · " + draft.id, pick);
    const right = fieldLabel(sideName(false) + " · B · " + other.name + " · " + other.id, second);
    const reverse = btn(
      "Swap",
      () => {
        swap = !swap;
        sides();
        clearIssue();
      },
      "border",
    );
    const slot = (label: HTMLLabelElement, left: boolean) =>
      box("source-slot", label, browse("Replace " + sideName(left), left));
    header.replaceChildren(slot(swap ? right : left, !swap), reverse, slot(swap ? left : right, swap));
    panel.sides(swap);
  }
  form.append(
    node("p", "", (other ? "Shared inputs" : name) + "  ·  Python is never executed."),
    other
      ? header
      : box("source-single", fieldLabel("Kernel", pick), browse("Add " + sideName(false) + "…", false)),
    ...(other
      ? []
      : [node("p", "hint", "Drop a second .py here to compare with this file as " + sideName(true) + ".")]),
    structural,
    box("source-target", fieldLabel("Target chip", chip), fieldLabel("Logical block", block)),
    preview,
    editor?.root ?? node("h3", "", "Shape & constants"),
    note,
    panel.root,
    err,
    box(
      "actions",
      btn("Reset inputs", () => render(false, false), "border"),
      run,
    ),
  );
  root.append(form);
  let bound: BoundField[] = [];
  const trials = scenarioPicker();
  panel.root.before(trials.root);
  const context = node("details", "input-context");
  context.append(node("summary", "", "Imports & host files"));
  for (const [i, source] of (other ? [draft, other] : [draft]).entries()) {
    const pickFiles = node("input");
    pickFiles.type = "file";
    pickFiles.multiple = true;
    pickFiles.accept = ".py";
    const label = (other ? (i ? "B · " : "A · ") : "") + "Attach Python modules";
    pickFiles.setAttribute("aria-label", label);
    const modules = inputModules(source.file);
    const hint = node(
      "p",
      "hint",
      modules.length
        ? "Imports · " + modules.join(", ")
        : "Optional · add the Python file that calls the kernel.",
    );
    pickFiles.onchange = async () => {
      const id = ++pending;
      try {
        const list = Array.from(pickFiles.files ?? []);
        if (!list.length) return;
        if (
          list.length > 8 ||
          list.reduce((s, f) => s + f.size, 0) > 1048576 ||
          list.some((f) => !f.name.endsWith(".py"))
        )
          throw Error("Select up to eight Python modules totalling 1 MiB.");
        const helpers = await Promise.all(list.map(async (f) => ({ name: f.name, raw: await f.text() })));
        if (id !== pending || !form.isConnected || !form.closest("dialog")?.open) return;
        const modules = [
          ...(source.modules ?? []).filter((m) => !helpers.some((h) => h.name === m.name)),
          ...helpers,
        ];
        const derived = withInputContext(inspectPython(source.file.raw), source.name, modules);
        const keep = Object.fromEntries(
          Object.entries(defaults()).filter(([key]) => panel.protectedValue(key)),
        );
        const next = {
          ...draft,
          index: pick.selectedIndex,
          swap,
          edited: Object.keys(keep),
          defaults: Object.keys(keep).length ? keep : undefined,
          sheet: editor?.sheet,
          launch: { chip: chips[chip.selectedIndex], block: block.valueAsNumber, inputs: {} },
          other: other && { ...other, index: second.selectedIndex },
        };
        Object.assign(i && next.other ? next.other : next, { file: derived, modules });
        reopen(next);
      } catch (e) {
        err.textContent = (e as Error).message;
      }
    };
    context.append(hint, box("structure-top", node("span", "", label), pickFiles));
  }
  note.after(context);
  const facts = node("p", "hint");
  context.append(facts);
  function render(saved: boolean, restore = true) {
    trials.clear();
    checking++;
    err.textContent = "";
    structural.replaceChildren();
    const split =
      hasEngineScopes(file, current()) ||
      !!(other && hasEngineScopes(other.file, other.file.kernels[second.selectedIndex]));
    form.classList.toggle("split-source", split);
    context.hidden = split;
    if (split) {
      structural.append(
        node(
          "p",
          "hint",
          "Separate Cube and Vector scopes. Simulate a pipeline, test rate changes and inspect the grid, or inspect structure without a shape.",
        ),
      );
      const actions = box(
        "actions",
        btn(other ? "Inspect A" : "Inspect structure", () => showStructure(form, file, current()), "border"),
      );
      if (other)
        actions.append(
          btn(
            "Inspect B",
            () => showStructure(form, other.file, other.file.kernels[second.selectedIndex]),
            "border",
          ),
        );
      const a = { ...draft, index: pick.selectedIndex };
      const b = other && { ...other, index: second.selectedIndex };
      const left = hasEngineScopes(file, current()),
        right = b && hasEngineScopes(b.file, b.file.kernels[b.index]);
      if (left)
        actions.prepend(
          btn(
            other ? "Simulate A" : "Simulate pipeline",
            () => showCross(form, chip.value, a),
            right ? "border" : "primary",
          ),
        );
      if (b && right)
        actions.append(btn("Simulate B", () => showCross(form, chip.value, b), left ? "border" : "primary"));
      if (b && left && right)
        actions.prepend(
          btn("Compare pipelines", () => showCross(form, chip.value, swap ? b : a, swap ? a : b), "primary"),
        );
      structural.append(actions);
      sides();
      run.disabled = true;
      return;
    }
    run.disabled = false;
    if (!saved) block.value = "0";
    try {
      bound = panel.reset(
        { ...draft, index: pick.selectedIndex },
        other && { ...other, index: second.selectedIndex },
        saved ? draft : undefined,
        restore,
      );
    } catch (e) {
      bound = [];
      run.disabled = true;
      err.textContent = (e as Error).message;
    }
    sides();
    editor?.reset(bound, saved ? draft.sheet : undefined, (k) => (edits.has(k) ? defaults()[k] : undefined));
    const imports = bound.filter((f) => f.imported);
    const host = bound.filter((f) => f.host);
    const unresolved = inputModules(file).filter((n) => !draft.modules?.some((m) => m.name === n));
    context.querySelector("summary")!.textContent =
      "Imports & host files" +
      (imports.length ? " · " + imports.length + " constants" : "") +
      (host.length ? " · " + host.length + " host hints" : "") +
      (unresolved.length ? " · " + unresolved.length + " not attached" : "");
    facts.textContent = bound
      .flatMap((f) =>
        f.imported
          ? [f.name + " = " + f.imported.value + " · " + f.imported.origin]
          : f.host
            ? [f.name + " · " + f.host.origin]
            : [],
      )
      .join(" / ");
    if (!other && !run.disabled && bound.length && !(saved && draft.defaults) && !panel.hasLocal())
      void checkShapes();
  }
  let checking = 0;
  async function checkShapes() {
    const id = ++checking;
    run.disabled = true;
    await trials.check(
      crossBundle(file, pick.selectedIndex),
      chip.value as (typeof chips)[number],
      (sample) => {
        panel.sample(sample);
        block.value = String(sample.block);
        clearIssue();
      },
    );
    if (id === checking && !form.classList.contains("split-source")) run.disabled = false;
  }
  pick.onchange = () => {
    const i = other?.file.kernels.findIndex((t) => t.name === current().name) ?? -1;
    if (i >= 0) second.selectedIndex = i;
    render(false);
  };
  second.onchange = () => render(false);
  chip.onchange = () => {
    showPreset();
    panel.refresh();
  };
  render(true);
  function clearIssue() {
    err.replaceChildren();
    for (const input of form.querySelectorAll("input[data-related],input[aria-invalid=true]")) {
      input.removeAttribute("aria-invalid");
      input.removeAttribute("data-related");
    }
  }
  form.oninput = () => {
    trials.clear();
    if (!form.classList.contains("split-source") && bound.length) run.disabled = false;
    if (!run.disabled) clearIssue();
  };
  function showIssue(error: Error) {
    let cause = error;
    while (cause.cause instanceof Error) cause = cause.cause;
    err.replaceChildren(error.message);
    function link(key: string, invalid: boolean, go = false) {
      const cell = editor?.firstCell(key);
      const input = cell?.value.trim() ? cell : panel.field(key);
      if (!input) return;
      input.setAttribute(invalid ? "aria-invalid" : "data-related", "true");
      const details = input.closest("details");
      if (details && invalid) details.open = true;
      const value = input.value.trim();
      const label = (input === cell ? "Row 1 · " : "") + key;
      const target = btn(
        go
          ? "Go to " + label
          : label + " = " + (value.length > 22 ? value.slice(0, 22) + "…" : value || "empty"),
        () => {
          if (details) details.open = true;
          input.focus({ preventScroll: true });
          input.select();
          input.scrollIntoView({ block: "center", inline: "nearest" });
        },
      );
      if (invalid) target.dataset.invalid = "true";
      err.append(target);
    }
    if (cause instanceof InputIssue) link(cause.field, true, true);
    if (cause instanceof SourceIssue) {
      const {
        snippet: [before, token, after],
        references,
        invalid,
      } = cause;
      const code = node("code");
      code.append(before, node("mark", "", token), after);
      err.append(code);
      if (cause.message.includes("· Unsupported") && !invalid)
        err.append(
          node(
            "span",
            "",
            "The analyzer does not support the highlighted code. Related inputs are shown for context.",
          ),
        );
      const field = invalid && bound.find((f) => invalid === f.left || invalid === f.right);
      if (field) {
        err.append(node("span", "", "Check this input"));
        link(field.name, true);
      } else {
        const related = bound.filter(
          (f) => (f.left && references.has(f.left)) || (f.right && references.has(f.right)),
        );
        if (related.length) err.append(node("span", "", "Related inputs"));
        for (const f of related) link(f.name, false);
      }
    }
    err.scrollIntoView({ block: "nearest" });
  }
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (run.disabled || form.classList.contains("split-source")) return;
    const buttons = Array.from(form.querySelectorAll("input,select,textarea,button")).filter(
      (c) => !c.hasAttribute("disabled"),
    );
    const original = run.textContent;
    for (const control of buttons) control.setAttribute("disabled", "");
    run.textContent = "Estimating…";
    clearIssue();
    try {
      const alive = () => form.isConnected && !!form.closest("dialog")?.open;
      const next: SourceDraft = {
        ...draft,
        index: pick.selectedIndex,
        launch: { chip: chips[chip.selectedIndex], block: block.valueAsNumber, inputs: {} },
        edited: [...edits],
        sheet: editor?.sheet,
        defaults: defaults(),
        swap,
        other: other ? { ...other, index: second.selectedIndex } : undefined,
      };
      const result = await analyzeDraft(next, alive, (n) => {
        run.textContent = "Estimating " + n + " / " + next.sheet!.rows.length + "…";
      });
      if (alive()) install(result.after, next, result.before, result.batch);
    } catch (e) {
      showIssue(e as Error);
    } finally {
      for (const control of buttons) control.removeAttribute("disabled");
      run.textContent = original;
    }
  };
  return other ? undefined : (f: File) => replace(f, false);
}
