import type { SharedAnalysis } from "./source-session.ts";
import { validateRef } from "./github.ts";
import { keys, ratesFor } from "./estimate.ts";
import { chips, maxShapes } from "../collector/source-settings.ts";
import { checkLimits } from "./performance.ts";

const prefix = "#kpl=1.";
const maxBytes = 64 * 1024;
const maxLength = 8192;
const tooLong = "This analysis is too large for a link. Save offline HTML instead.";
const invalid = "Incomplete or invalid analysis link. Ask for the full link or an offline report.";
function check(ok: unknown): asserts ok {
  if (!ok) throw Error(invalid);
}
const index = (x: unknown) => Number.isSafeInteger(x) && Number(x) >= 0;
const text = (x: unknown) => typeof x === "string";
function validate(data: SharedAnalysis) {
  check(data && Array.isArray(data.sources) && [1, 2].includes(data.sources.length));
  for (const source of data.sources) {
    validateRef(source);
    check(
      text(source.kernel) &&
        source.kernel &&
        index(source.index) &&
        text(source.digest) &&
        /^[a-f0-9]{64}$/.test(source.digest),
    );
  }
  check(typeof data.swap === "boolean" && chips.includes(data.chip) && index(data.block));
  check(
    data.values &&
      typeof data.values === "object" &&
      !Array.isArray(data.values) &&
      Object.values(data.values).every(text),
  );
  check(Array.isArray(data.edited) && data.edited.every(text));
  check(index(data.row));
  if (data.sheet !== undefined) {
    const sheet = data.sheet;
    check(
      data.sources.length === 2 &&
        sheet &&
        Array.isArray(sheet.columns) &&
        sheet.columns.length &&
        sheet.columns.length <= 256 &&
        new Set(sheet.columns).size === sheet.columns.length,
    );
    check(sheet.columns.every((k) => text(k) && Object.hasOwn(data.values, k)));
    check(
      Array.isArray(sheet.rows) &&
        sheet.rows.length <= maxShapes &&
        data.row < sheet.rows.length &&
        sheet.rows.every((r) => Array.isArray(r) && r.length === sheet.columns.length && r.every(text)),
    );
  } else check(data.row === 0);
  const s = data.state;
  check(
    s &&
      ["Review", "Dataflow", "Buffers", "Pipeline", "Performance", "Compare"].includes(s.view ?? "") &&
      index(s.index),
  );
  check(s.view !== "Compare" || data.sources.length === 2);
  for (const field of [s.buffer, s.scope, s.mode]) check(field === undefined || text(field));
  for (const item of [s.instruction, s.vectorLane, s.compare?.instruction, s.compare?.vectorLane])
    check(item === undefined || index(item));
  if (s.compare !== undefined) {
    const pick = s.compare;
    check(pick && data.sources.length === 2 && ["Before", "After"].includes(pick.side) && index(pick.index));
    check(pick.sha256 === data.sources[Number((pick.side === "After") !== data.swap)].digest);
  }
  if (s.compareZoom !== undefined) check([1, 2, 4, 8, 16, 32].includes(s.compareZoom));
  if (s.compareCritical !== undefined) check(typeof s.compareCritical === "boolean");
  if (s.timing !== undefined) {
    const rates = ratesFor(data.chip, s.timing);
    check(s.timing && keys.every((k) => rates[k] === s.timing![k]));
  }
  if (s.rates !== undefined) {
    try {
      checkLimits(s.rates, { launch: false });
    } catch {
      throw Error(invalid);
    }
  }
  return data;
}

export function presetShare(data: SharedAnalysis): SharedAnalysis {
  const { timing, rates, ...state } = data.state;
  const preset = ratesFor(data.chip);
  if (!rates && (!timing || keys.every((k) => preset[k] === timing[k]))) return data;
  return { ...data, state };
}

export async function encodeShare(data: SharedAnalysis) {
  const raw = new TextEncoder().encode(JSON.stringify(validate(data)));
  if (raw.length > maxBytes) throw Error(tooLong);
  const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  if (bytes.length > maxLength * 0.75) throw Error(tooLong);
  const code =
    prefix +
    btoa(String.fromCharCode(...bytes))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
  if (code.length > maxLength) throw Error(tooLong);
  return code;
}

export async function decodeShare(hash: string): Promise<SharedAnalysis> {
  if (!hash.startsWith(prefix))
    throw Error("This analysis needs a different viewer version. Ask for an offline report.");
  check(hash.length <= maxLength && /^[\w-]+$/.test(hash.slice(prefix.length)));
  try {
    const compressed = atob(hash.slice(prefix.length).replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(compressed, (c) => c.charCodeAt(0));
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
    const reader = stream.getReader();
    const out = new Uint8Array(maxBytes);
    let pos = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > maxBytes - pos) {
        await reader.cancel();
        throw Error(invalid);
      }
      out.set(value, pos);
      pos += value.length;
    }
    const data = validate(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(out.subarray(0, pos))));
    // Pinned examples predate the rename. Source requests deliberately reject HTTP redirects.
    for (const source of data.sources) {
      if (source.repo.toLowerCase() === "lijiahang226/kernel-pipeline-lab")
        source.repo = "lijiahang226/kerneltempo";
    }
    return data;
  } catch {
    throw Error(invalid);
  }
}

export function linkFor(page: string, code: string) {
  const url = new URL(page);
  if (!["https:", "http:"].includes(url.protocol)) return;
  url.search = "";
  url.username = url.password = "";
  url.hash = code;
  if (url.href.length > maxLength) throw Error(tooLong);
  return url.href;
}
