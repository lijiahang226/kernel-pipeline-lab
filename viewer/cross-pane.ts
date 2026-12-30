import { simulateCross } from "../collector/cross-source.ts";
import {
  crossBundle,
  trialLaunch,
  helperNames,
  paddingHint,
  siblingNames,
  type Companion,
  type CrossBundle,
  type CrossInputs,
} from "../collector/cross-input.ts";
import { bindFields } from "../collector/source-pair.ts";
import { chips, chipLabel, hasSpecs, type Chip } from "../collector/source-settings.ts";
import { SourceIssue } from "../collector/python.ts";
import type { InputSource, SourcePicker } from "./source-session.ts";
import { scenarioPicker } from "./scenario-picker.ts";
import { withInputContext } from "../collector/input-context.ts";
import { box, btn, node } from "./widgets.ts";
import { crossDashboard } from "./cross-dashboard.ts";

type Source = InputSource & { index: number };
export function showCross(form: HTMLFormElement, target: string, first: Source, second?: Source) {
  const sources = second ? [first, second] : [first];
  const sideName = (i: number) => (second ? (i ? "After" : "Before") : "");
  const dialog = form.closest("dialog")!,
    heading = document.getElementById("modal-title")!,
    title = heading.textContent;
  heading.textContent = second ? "Compare cross-core pipelines" : "Cross-core pipeline";
  const host = box("structure-view cross-pane"),
    result = box(""),
    err = node("div", "source-error");
  err.setAttribute("role", "alert");
  const chip = node("select"),
    block = node("input"),
    input = node("textarea");
  for (const name of chips) chip.add(new Option(chipLabel(name), name));
  chip.value = target;
  chip.setAttribute("aria-label", "Simulation chip");
  block.type = "number";
  block.min = "0";
  block.value = "0";
  block.required = true;
  block.setAttribute("aria-label", "Simulation block");
  input.setAttribute("aria-label", "Scenario JSON");
  input.spellcheck = false;
  const panel = node("details", "cross-inputs"),
    warning = node("p", "hint");
  const entries = sources.map((s) => s.file.kernels[s.index]);
  const files: Companion[][] = sources.map(() => []);
  const constants = sources.map(() => node("p", "hint"));
  const status = node("p", "hint");
  status.setAttribute("role", "status");
  const abort = new AbortController();
  const { signal } = abort;
  dialog.addEventListener("close", () => abort.abort(), { signal });
  let bundles: CrossBundle[] = [];
  let edited = false;
  function fields() {
    return bindFields(bundles[0].k.fields, bundles[1]?.k.fields ?? []);
  }
  const reset = (preserve = false) => {
    bundles = [];
    bundles = sources.map((s, i) =>
      side(i, () => {
        const imports = helperNames(s.file);
        const file = withInputContext(s.file, s.name, files[i]);
        return crossBundle(
          file,
          s.index,
          files[i].filter((h) => imports.includes(h.name)),
        );
      }),
    );
    const previous = preserve && edited ? scenario() : undefined;
    const bound = fields();
    let values: CrossInputs = {};
    try {
      const defaults = bundles.map(({ file, k }) => trialLaunch(file, k, chip.value as Chip));
      values = Object.fromEntries(
        bound.map((f) => [f.name, f.left ? defaults[0][f.left] : defaults[1][f.right!]]),
      );
      for (const obj of defaults)
        for (const [key, v] of Object.entries(obj)) {
          if (!bound.some((f) => f.left === key || f.right === key)) values[key] = v;
        }
    } catch {
      values = {};
    }
    if (previous) {
      const oldFields = new Set(entries.flatMap((k) => k.fields.map((f) => f.name)));
      for (const [key, v] of Object.entries(previous))
        if (!oldFields.has(key) || bound.some((f) => f.name === key)) values[key] = v;
    }
    edited = !!previous;
    input.value = JSON.stringify(values, null, 2);
  };
  const invalidate = () => {
    err.replaceChildren();
    result.replaceChildren();
    warning.textContent =
      (hasSpecs(chip.value) ? "Peak-based estimate. " : "Illustrative chip rates. ") +
      (second ? "Both versions use these inputs. Verify equivalent work. " : "") +
      "Review the suggested values. Set branch controls with integer arrays or a sequence such as " +
      '{"sequence": 0, "patch": {"3": -1}}. Helpers stay in this tab.';
  };
  function scenario(): CrossInputs {
    if (input.value.length > 1024 * 1024) throw Error("Keep the scenario under 1 MiB.");
    const config = JSON.parse(input.value);
    if (!config || typeof config !== "object" || Array.isArray(config))
      throw Error("Use a JSON object of named inputs.");
    return config;
  }
  const fail = (e: unknown) => {
    panel.open = true;
    err.replaceChildren(node("b", "", e instanceof Error ? e.message : String(e)));
    const issue = e instanceof Error && e.cause instanceof SourceIssue ? e.cause : e;
    if (issue instanceof SourceIssue) {
      const [a, b, c] = issue.snippet,
        code = node("code");
      code.append(a, node("mark", "", b), c);
      err.append(code);
      const key = issue.invalid;
      for (const field of issue.references) {
        const token = JSON.stringify(field);
        const start = input.value.indexOf(token);
        if (start < 0 || !/^\s*:/.test(input.value.slice(start + token.length))) continue;
        const jump = btn("Edit " + field, () => {
          const offset = input.value.indexOf(":", start) + 1;
          const from = offset + /^\s*/.exec(input.value.slice(offset))![0].length;
          input.focus();
          input.setSelectionRange(from, from + /^[^,\n}]*/.exec(input.value.slice(from))![0].length);
          const row = input.value.slice(0, from).split("\n").length - 1;
          input.scrollTop = row * parseFloat(getComputedStyle(input).lineHeight) - input.clientHeight / 2;
        });
        jump.dataset.invalid = field;
        err.append(jump);
      }
      if (key && /scenario inputs/.test(issue.message) && !Object.hasOwn(JSON.parse(input.value), key)) {
        err.append(
          btn(
            "Try " + key + "[i] = i",
            () => {
              input.value = JSON.stringify({ ...JSON.parse(input.value), [key]: { sequence: 0 } }, null, 2);
              run();
            },
            "border",
          ),
          node("span", "hint", " Assumes consecutive indices. Review the selected branch."),
        );
      }
    }
  };
  function side<T>(i: number, fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      if (!second) throw e;
      throw Error(sideName(i) + " · " + (e as Error).message, { cause: e });
    }
  }
  function run(trial = false) {
    invalidate();
    try {
      if (!block.validity.valid) throw Error("Choose a non-negative integer block.");
      const config = scenario();
      const bound = fields();
      const inputs = sources.map((_, i) => {
        const values = { ...config };
        for (const f of bound) {
          const key = i ? f.right : f.left;
          if (!key) {
            delete values[f.name];
            continue;
          }
          if (key !== f.name && Object.hasOwn(config, f.name)) values[key] = config[f.name];
        }
        return values;
      });
      const target = chip.value as Chip;
      const load = (i: number, j: number, suggest = false) =>
        side(i, () => simulateCross(bundles[i], inputs[i], target, j, undefined, suggest));
      const plans = sources.map((_, i) => load(i, block.valueAsNumber, trial));
      const suggested: CrossInputs = Object.create(null);
      for (const [i, plan] of plans.entries()) {
        constants[i].textContent = plan.imported.join(" · ");
        const hint = paddingHint(bundles[i], inputs[i]);
        if (hint) result.append(node("p", "cross-warning", (second ? sideName(i) + " · " : "") + hint));
        for (const key of plan.scenarios) {
          if (!Object.hasOwn(inputs[i], key)) {
            suggested[key] = { sequence: 0 };
            inputs[i] = { ...inputs[i], [key]: suggested[key] };
          }
        }
      }
      if (Object.keys(suggested).length) input.value = JSON.stringify({ ...config, ...suggested }, null, 2);
      result.append(
        crossDashboard(plans, load, (j) => {
          block.value = String(j);
          dialog.scrollTop = 0;
        }),
      );
      panel.open = false;
    } catch (e) {
      fail(e);
    }
  }
  const submit = btn(second ? "Run comparison" : "Run simulation", () => run(), "primary");
  const reader = (document.getElementById("files") as SourcePicker).readHelpers;
  const downloaded: Companion[][] = sources.map(() => []);
  const controls: HTMLInputElement[] = [];
  const refreshHints: (() => void)[] = [];
  const resetButton = btn("Reset suggestions", () => refresh(false));
  const trials = scenarioPicker();
  function busy(value: boolean) {
    for (const control of [submit, chip, block, input, resetButton, ...controls]) control.disabled = value;
  }
  function refresh(preserve: boolean) {
    if (signal.aborted || !host.isConnected) return;
    invalidate();
    for (const hint of refreshHints) hint();
    for (const label of constants) label.textContent = "";
    try {
      reset(preserve);
      submit.disabled = false;
      trials.clear();
      if (!second && !edited) {
        busy(true);
        let selected = false;
        void trials
          .check(bundles[0], chip.value as Chip, (sample) => {
            selected = true;
            input.value = JSON.stringify(sample.inputs, null, 2);
            block.value = String(sample.block);
            run(true);
          })
          .finally(() => {
            busy(false);
            if (!selected && !signal.aborted && host.isConnected) run(true);
          });
      } else run(!edited);
    } catch (e) {
      submit.disabled = !bundles.length;
      fail(e);
    }
  }
  async function start() {
    const missing: string[] = [];
    busy(true);
    for (const [i, { ref, file, modules }] of sources.entries()) {
      if (modules) files[i] = downloaded[i] = modules;
      if (!reader || !ref) continue;
      const names = siblingNames(file).filter((name) => name !== ref.path.split("/").at(-1));
      if (!names.length) continue;
      status.textContent = "Reading sibling modules at " + ref.sha.slice(0, 10) + "…";
      try {
        if (!modules) files[i] = downloaded[i] = await reader(ref, names, signal);
      } catch {
        if (signal.aborted) return;
      }
      if (signal.aborted || !host.isConnected) return;
      missing.push(...names.filter((name) => !files[i].some((f) => f.name === name)));
    }
    if (signal.aborted || !host.isConnected) return;
    status.textContent = missing.length
      ? "Could not load " + missing.join(", ") + ". Add local helpers under Shape & branch controls."
      : "";
    busy(false);
    refresh(false);
  }
  function attach({ file }: Source, i: number) {
    const helpers = node("input"),
      hint = node("p", "hint");
    const modules = helperNames(file, true);
    helpers.type = "file";
    helpers.multiple = true;
    helpers.accept = ".py";
    controls.push(helpers);
    helpers.setAttribute("aria-label", (second ? sideName(i) + " · " : "") + "Imported Python helpers");
    const update = () => {
      const missing = modules.filter((name) => !files[i].some((f) => f.name === name));
      hint.textContent = [
        files[i].length ? "Loaded " + files[i].map((f) => f.name).join(", ") : "",
        missing.length ? "Missing imports? Add " + missing.join(", ") : "",
      ]
        .filter(Boolean)
        .join(" · ");
    };
    refreshHints.push(update);
    helpers.onchange = async () => {
      invalidate();
      busy(true);
      try {
        const list = Array.from(helpers.files ?? []);
        if (
          list.length > 8 ||
          list.some((f) => !f.name.endsWith(".py")) ||
          list.reduce((v, f) => v + f.size, 0) > 1024 * 1024
        )
          throw Error("Select up to eight Python modules totalling 1 MiB.");
        const added = await Promise.all(list.map(async (f) => ({ name: f.name, raw: await f.text() })));
        if (signal.aborted || !host.isConnected) return;
        files[i] = [...downloaded[i].filter((f) => !added.some((a) => a.name === f.name)), ...added];
        status.textContent = "";
        busy(false);
        refresh(true);
      } catch (e) {
        busy(false);
        helpers.value = "";
        fail(e);
      }
    };
    update();
    return box(
      "",
      hint,
      constants[i],
      box(
        "structure-top",
        node("b", "", (second ? sideName(i) + " · " : "") + "Imports & host files"),
        helpers,
      ),
    );
  }
  input.oninput = () => {
    trials.clear();
    edited = true;
    invalidate();
  };
  block.oninput = () => {
    trials.clear();
    invalidate();
  };
  chip.onchange = () => {
    trials.clear();
    if (edited) invalidate();
    else refresh(false);
  };
  const back = btn(
    "Back to inputs",
    () => {
      abort.abort();
      host.remove();
      form.hidden = false;
      heading.textContent = title;
      dialog.scrollTop = 0;
    },
    "border",
  );
  panel.append(
    node("summary", "", "Shape & branch controls · " + entries.map((k) => k.name).join(" / ")),
    ...sources.map(attach),
    warning,
    input,
    resetButton,
  );
  host.append(box("structure-top", back, chip, box("cross-block", node("span", "", "Block"), block), submit));
  if (second)
    host.append(
      node(
        "p",
        "hint cross-files",
        sources.map((s, i) => sideName(i) + " · " + s.name + " · " + entries[i].name).join("    /    "),
      ),
    );
  host.append(status, trials.root, panel, err, result);
  form.hidden = true;
  form.after(host);
  dialog.scrollTop = 0;
  void start();
  back.focus({ preventScroll: true });
}
