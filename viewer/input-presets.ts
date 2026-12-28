import { chips, type Chip } from "../collector/source-settings.ts";
import { read } from "../collector/shapes.ts";
import type { Field } from "../collector/python.ts";
import type { InputSource } from "./source-session.ts";

export type Preset = { chip: Chip; values: Record<string, string> };

export function presetKey(first: InputSource, second?: InputSource) {
  const parts = [];
  for (const f of second ? [first, second] : [first]) {
    if (!f.digest || !/^[0-9a-f]{64}$/.test(f.digest)) return;
    parts.push((f.ref ? "github" : "local") + "." + f.digest + "." + (f.index ?? 0));
  }
  return "kpl:defaults:v1:" + parts.join(":");
}

export function scalarValues(fields: Field[], values: Record<string, string>) {
  const entries: [string, string][] = [];
  for (const f of fields) {
    if (f.kind === "array" || !Object.hasOwn(values, f.name)) continue;
    const v = values[f.name];
    if (typeof v !== "string" || !v.trim() || v.length > 256)
      throw Error("Check " + f.name + " before saving.");
    read(f, v);
    entries.push([f.name, v]);
  }
  return Object.fromEntries(entries);
}

export function loadPreset(key: string, fields: Field[]): Preset | undefined {
  try {
    const raw = localStorage.getItem(key);
    if (!raw || raw.length > 65536) return;
    const saved = JSON.parse(raw);
    if (
      !chips.includes(saved?.chip) ||
      !saved.values ||
      typeof saved.values !== "object" ||
      Array.isArray(saved.values)
    )
      return;
    return { chip: saved.chip, values: scalarValues(fields, saved.values) };
  } catch {
    return;
  }
}
