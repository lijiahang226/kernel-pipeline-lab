import { chips } from "../collector/source.ts";
import { chipLabel, hasSpecs, profile } from "../collector/source-settings.ts";
import { rowInputs, type Batch, type ShapeSheet } from "../collector/shapes.ts";
import { shapeEditor } from "./shape-editor.ts";
import type { BoundField } from "../collector/source-pair.ts";
import { analyzeDraft, type SourceDraft, type InputSource } from "./source-session.ts";
import type { Tir } from "./tir.ts";
import { node, box, btn } from "./widgets.ts";

import { inputPanel } from "./input-panel.ts";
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
    err = node("p", "source-error");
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
  const panel = inputPanel(() => chips[chip.selectedIndex], editor);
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
        err.textContent = "";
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
    box("source-target", fieldLabel("Target chip", chip), fieldLabel("Logical block", block)),
    preview,
    editor?.root ?? node("h3", "", "Shape & constants"),
    note,
    panel.root,
    err,
    box(
      "actions",
      btn("Reset inputs", () => render(false), "border"),
      run,
    ),
  );
  root.append(form);
  let bound: BoundField[] = [];
  function render(saved: boolean) {
    err.textContent = "";
    run.disabled = false;
    if (!saved) block.value = "0";
    try {
      bound = panel.reset(
        { ...draft, index: pick.selectedIndex },
        other && { ...other, index: second.selectedIndex },
        saved ? draft : undefined,
      );
    } catch (e) {
      bound = [];
      run.disabled = true;
      err.textContent = (e as Error).message;
    }
    sides();
    editor?.reset(bound, saved ? draft.sheet : undefined, (k) => (edits.has(k) ? defaults()[k] : undefined));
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
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (run.disabled) return;
    const buttons = Array.from(form.querySelectorAll("input,select,textarea,button")).filter(
      (c) => !c.hasAttribute("disabled"),
    );
    const original = run.textContent;
    for (const control of buttons) control.setAttribute("disabled", "");
    run.textContent = "Estimating…";
    err.textContent = "";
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
      if (!editor?.root.querySelector(".shape-sheet:not([hidden])")) panel.reveal();
      err.textContent = (e as Error).message;
      err.scrollIntoView({ block: "nearest" });
    } finally {
      for (const control of buttons) control.removeAttribute("disabled");
      run.textContent = original;
    }
  };
  return other ? undefined : (f: File) => replace(f, false);
}
