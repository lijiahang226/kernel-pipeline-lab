import { checkScenarios, type Sample } from "../collector/scenarios.ts";
import type { CrossBundle } from "../collector/cross-input.ts";
import type { Chip } from "../collector/source-settings.ts";
import { box, btn, node } from "./widgets.ts";

export function scenarioPicker() {
  const root = box("input-choices trial-choices");
  root.hidden = true;
  let version = 0;
  function clear() {
    version++;
    root.hidden = true;
    root.replaceChildren();
  }
  async function check(bundle: CrossBundle, chip: Chip, choose: (sample: Sample) => void) {
    clear();
    const id = version;
    const alive = () => id === version && root.isConnected && !!root.closest("dialog")?.open;
    root.hidden = false;
    root.textContent = "Checking example shapes…";
    root.setAttribute("role", "status");
    try {
      const { checked, best } = await checkScenarios(bundle, chip, alive);
      if (!alive()) return;
      if (!best) {
        root.textContent = "No active sample found. Check the inputs and branch controls.";
        return;
      }
      const status = node("span", "sample-status");
      const buttons = new Map<Sample, HTMLButtonElement>();
      const apply = (sample: Sample) => {
        for (const [other, button] of buttons) button.setAttribute("aria-pressed", String(sample === other));
        status.textContent =
          sample.active +
          "/" +
          sample.tested +
          " sampled blocks active" +
          (sample.block ? " · showing block " + sample.block : "") +
          (sample.issue ? " · Partial · " + sample.issue : "") +
          (!sample.loads && checked.some((s) => s.loads) ? " · No input transfer in sample" : "");
        status.classList.toggle("input-attention", !!sample.issue);
        choose(sample);
      };
      root.replaceChildren(node("span", "", "Trial shapes"));
      for (const sample of checked) {
        if (!sample.active) continue;
        const count = checked.filter((o) => o.active && o.label === sample.label);
        const label = count.length > 1 ? sample.label + " " + (count.indexOf(sample) + 1) : sample.label;
        const b = btn(label, () => apply(sample), "border");
        const baseline = checked[0].inputs;
        b.title =
          Object.entries(sample.inputs)
            .filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(baseline[key]))
            .map(
              ([key, v]) =>
                key +
                " = " +
                (Array.isArray(v) ? "[" + v.slice(0, 3).join(", ") + (v.length > 3 ? "…" : "") + "]" : v),
            )
            .join(" · ") || "Initial suggestions";
        buttons.set(sample, b);
        root.append(b);
      }
      root.append(status);
      apply(best);
    } catch {
      if (alive()) root.textContent = "Check the source inputs before trying sample shapes.";
    }
  }
  return { root, clear, check };
}
