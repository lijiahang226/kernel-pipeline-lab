import type { SourcePicker, SharedAnalysis } from "./source-session.ts";
import { encodeShare, linkFor } from "./share.ts";
import { node, box, btn } from "./widgets.ts";
import { chipLabel } from "../collector/source-settings.ts";

function description(data: SharedAnalysis, parameters: string) {
  const files = data.sources.slice();
  if (data.swap) files.reverse();
  const lines = files.map((f, i) =>
    node(
      "code",
      "",
      (files.length === 1 ? "Source" : i ? "After" : "Before") +
        " · " +
        f.repo +
        " / " +
        f.path +
        " @ " +
        f.sha.slice(0, 10),
    ),
  );
  const count = data.sheet?.rows.length;
  const summary =
    chipLabel(data.chip) +
    " · Block " +
    data.block +
    (count ? " · Shape " + (data.row + 1) + " of " + count : "") +
    " · " +
    data.state.view;
  const values = JSON.parse(parameters);
  const fields = data.sheet?.columns ?? Object.keys(values);
  const shape = fields.map((k) => k + "=" + JSON.stringify(values[k])).join(" · ");
  return box("share-meta", node("b", "", summary), node("code", "share-shape", shape), ...lines);
}
export async function shareDialog(picker: SourcePicker) {
  const dialog = document.querySelector("dialog")!;
  const root = document.getElementById("content")!;
  const data = picker.snapshot();
  const actions = box("actions share-actions");
  const offline = btn("Save offline HTML", () => picker.offline(), "primary");
  actions.append(offline);
  document.getElementById("modal-title")!.textContent = "Share analysis";
  const hint = node("p", "", "Preparing link…");
  const note = node("p", "copy-note");
  note.setAttribute("role", "status");
  root.replaceChildren(hint, actions);
  dialog.showModal();
  if (!data) {
    hint.textContent =
      "Send an offline HTML report to share this view. Live links require public GitHub sources for every version. Local files stay on this device.";
    return;
  }
  try {
    root.prepend(description(data, picker.parameters()));
    const code = await encodeShare(data);
    if (!actions.isConnected || !dialog.open) return;
    const url = linkFor(location.href, code);
    const loopback = /^(localhost|127(?:\.\d+){3}|\[::1\])$/i.test(location.hostname);
    hint.textContent = url
      ? (loopback ? "Local preview. This link works only on this computer. " : "") +
        "The viewer fetches the pinned public files and repeats this analysis."
      : "This viewer is a local file. Send the offline HTML, or copy a code to paste into another viewer’s start page.";
    const privacy = node(
      "p",
      "hint",
      "The " +
        (url ? "link" : "code") +
        " includes all shape rows, control values and chip settings." +
        (data.state.rates ? " It also includes Roofline rates and any entered work counts." : "") +
        " Check them before sharing.",
    );
    const output = node("input", "share-url");
    output.readOnly = true;
    output.setAttribute("aria-label", url ? "Analysis link" : "Analysis code");
    output.value = url ?? code;
    output.onclick = () => output.select();
    const copy = btn(
      url ? "Copy link" : "Copy analysis code",
      async () => {
        try {
          await navigator.clipboard.writeText(output.value);
          note.textContent = url ? "Link copied." : "Analysis code copied.";
        } catch {
          output.focus();
          output.select();
          note.textContent = "Selected for copying. Press Ctrl+C or ⌘C.";
        }
      },
      url ? "primary" : "border",
    );
    if (url) offline.className = "border";
    actions.before(privacy, output, note);
    actions.append(copy);
  } catch (e) {
    hint.textContent = (e as Error).message;
  }
}
