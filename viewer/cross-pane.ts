import { simulateCross } from "../collector/cross-source.ts";
import {
  crossBundle,
  trialLaunch,
  helperNames,
  type Companion,
  type CrossInputs,
} from "../collector/cross-input.ts";
import { bindFields } from "../collector/source-pair.ts";
import { chips, chipLabel, hasSpecs, type Chip } from "../collector/source-settings.ts";
import { SourceIssue, type SourceFile } from "../collector/python.ts";
import { box, btn, node } from "./widgets.ts";
import { crossDashboard } from "./cross-dashboard.ts";

type Source = { file: SourceFile; index: number; name: string };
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
  function fields() {
    return bindFields(entries[0].fields, entries[1]?.fields ?? []);
  }
  const reset = () => {
    try {
      const defaults = sources.map(({ file }, i) => trialLaunch(file, entries[i], chip.value as Chip));
      const bound = fields();
      const values = Object.fromEntries(
        bound.map((f) => [f.name, f.left ? defaults[0][f.left] : defaults[1][f.right!]]),
      );
      for (const obj of defaults)
        for (const [key, v] of Object.entries(obj)) {
          if (!bound.some((f) => f.left === key || f.right === key)) values[key] = v;
        }
      input.value = JSON.stringify(values, null, 2);
    } catch {
      input.value = "{}";
    }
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
  const files: Companion[][] = sources.map(() => []);
  function side<T>(i: number, fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      if (!second) throw e;
      throw Error(sideName(i) + " · " + (e as Error).message, { cause: e });
    }
  }
  function run() {
    invalidate();
    try {
      if (!block.validity.valid) throw Error("Choose a non-negative integer block.");
      if (input.value.length > 1024 * 1024) throw Error("Keep the scenario under 1 MiB.");
      const config: CrossInputs = JSON.parse(input.value);
      if (!config || typeof config !== "object" || Array.isArray(config))
        throw Error("Use a JSON object of named inputs.");
      const bound = fields();
      const bundles = sources.map((s, i) => side(i, () => crossBundle(s.file, s.index, files[i])));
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
      const load = (i: number, j: number) => side(i, () => simulateCross(bundles[i], inputs[i], target, j));
      const plans = sources.map((_, i) => load(i, block.valueAsNumber));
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
  const submit = btn(second ? "Run comparison" : "Run simulation", run, "primary");
  let pending = 0;
  function attach({ file }: Source, i: number) {
    const helpers = node("input"),
      hint = node("p", "hint");
    const modules = helperNames(file, true);
    helpers.type = "file";
    helpers.multiple = true;
    helpers.accept = ".py";
    helpers.setAttribute("aria-label", (second ? sideName(i) + " · " : "") + "Imported Python helpers");
    const update = () => {
      const missing = modules.filter((name) => !files[i].some((f) => f.name === name));
      hint.textContent = missing.length
        ? "If definitions are missing, add these local imports together: " + missing.join(", ")
        : files[i].map((f) => f.name).join(", ");
    };
    helpers.onchange = async () => {
      invalidate();
      files[i] = [];
      submit.disabled = true;
      helpers.disabled = true;
      pending++;
      try {
        const list = Array.from(helpers.files ?? []);
        if (list.length > 8 || list.reduce((v, f) => v + f.size, 0) > 1024 * 1024)
          throw Error("Select up to eight imported helpers totalling 1 MiB.");
        files[i] = await Promise.all(list.map(async (f) => ({ name: f.name, raw: await f.text() })));
      } catch (e) {
        helpers.value = "";
        fail(e);
      } finally {
        helpers.disabled = false;
        submit.disabled = --pending > 0;
        update();
      }
    };
    update();
    return box(
      "",
      hint,
      box(
        "structure-top",
        node("b", "", (second ? sideName(i) + " · " : "") + "Imported .py helpers"),
        helpers,
      ),
    );
  }
  input.oninput = invalidate;
  block.oninput = invalidate;
  chip.onchange = invalidate;
  const back = btn(
    "Back to inputs",
    () => {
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
    btn("Reset suggestions", () => {
      reset();
      invalidate();
    }),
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
  host.append(panel, err, result);
  form.hidden = true;
  form.after(host);
  dialog.scrollTop = 0;
  reset();
  run();
  back.focus({ preventScroll: true });
}
