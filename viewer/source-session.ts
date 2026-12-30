import { analyzeGrid, type Launch } from "../collector/source.ts";
import { analyzePair, bindFields, type SourceSide } from "../collector/source-pair.ts";
import { analyzeBatch, read, rowInputs, type Batch, type ShapeSheet } from "../collector/shapes.ts";
import type { Ref } from "./github.ts";
import type { MixedState } from "./mixed.ts";
import type { Tir } from "./tir.ts";

export type InputSource = SourceSide & {
  ref?: Ref;
  digest?: string;
  modules?: { name: string; raw: string }[];
};
export interface SourceDraft extends InputSource {
  other?: InputSource;
  swap?: boolean;
  launch?: Launch;
  edited?: string[];
  sheet?: ShapeSheet;
  defaults?: Record<string, string>;
}

export type SharedSource = Ref & { digest: string; kernel: string; index: number };
export type SharedAnalysis = {
  sources: SharedSource[];
  swap: boolean;
  chip: Launch["chip"];
  block: number;
  values: Record<string, string>;
  edited: string[];
  sheet?: ShapeSheet;
  row: number;
  state: Partial<MixedState>;
};

export type SourcePicker = HTMLInputElement & {
  readHelpers?: (ref: Ref, names: string[], signal: AbortSignal) => Promise<{ name: string; raw: string }[]>;
  openSources(
    sources: { file: File; ref: Ref; side: "Before" | "After"; neighbors?: string[] }[],
    signal: AbortSignal,
    share?: SharedAnalysis,
    progress?: (n: number) => void,
  ): Promise<void>;
  snapshot(): SharedAnalysis | undefined;
  parameters(): string;
  offline(): void;
  onReport?: () => void;
  onLocal?: () => void;
};

export function snapshot(
  draft: SourceDraft,
  state: MixedState,
  after: Tir,
  before?: Tir,
  batch?: Batch,
): SharedAnalysis | undefined {
  const { launch, other, swap, defaults, edited, sheet } = draft;
  if (!launch || !defaults || !!other !== !!before || !!sheet !== !!batch) return;
  const sources: SharedSource[] = [];
  const sides = other ? [draft, other] : [draft];
  const reports = before ? (swap ? [after, before] : [before, after]) : [after];
  for (const [i, side] of sides.entries()) {
    const f = reports[i];
    if (!side.ref || !side.digest || side.ref.sha !== f.revision || side.digest !== f.sha256) return;
    const index = side.index ?? 0;
    const { repo, path, sha } = side.ref;
    sources.push({ repo, path, sha, digest: side.digest, kernel: side.file.kernels[index].name, index });
  }
  const {
    view,
    index,
    mode,
    scope,
    buffer,
    vectorLane,
    instruction,
    compare,
    compareCritical,
    compareZoom,
    timing,
    rates,
  } = state;
  return {
    sources,
    swap: !!swap,
    chip: launch.chip,
    block: launch.block,
    values: defaults,
    edited: edited ?? [],
    sheet,
    row: batch?.index ?? 0,
    state: {
      view,
      index,
      mode,
      scope,
      buffer,
      vectorLane,
      instruction,
      compare,
      compareCritical,
      compareZoom,
      timing,
      rates,
    },
  };
}

export function restoreDraft(sources: InputSource[], data: SharedAnalysis): SourceDraft {
  const [first, other] = data.sources.map((src, i) => {
    const side = sources[i];
    if (
      !side ||
      side.digest !== src.digest ||
      side.revision !== src.sha ||
      side.file.kernels[src.index]?.name !== src.kernel
    )
      throw Error("The shared source or kernel no longer matches. Ask for the original offline report.");
    return { ...side, index: src.index };
  });
  return {
    ...first,
    other,
    launch: { chip: data.chip, block: data.block, inputs: {} },
    defaults: data.values,
    edited: data.edited,
    swap: data.swap,
    sheet: data.sheet,
  };
}

export async function analyzeDraft(
  draft: SourceDraft,
  alive: () => boolean,
  progress: (n: number) => void,
  selected?: number,
): Promise<{ after: Tir; before?: Tir; batch?: Batch }> {
  const { launch, defaults, other, sheet, swap } = draft;
  if (!launch || !defaults) throw Error("Missing kernel inputs.");
  const kernel = draft.file.kernels[draft.index ?? 0];
  const fields = bindFields(kernel.fields, other?.file.kernels[other.index ?? 0].fields ?? []);
  const names = new Set(fields.map((f) => f.name));
  if (
    Object.keys(defaults).length !== names.size ||
    fields.some((f) => !Object.hasOwn(defaults, f.name)) ||
    sheet?.columns.some((k) => !names.has(k))
  )
    throw Error("The inputs do not match this kernel.");
  if (sheet) {
    if (!other) throw Error("A shape batch requires a pair of source files.");
    const edits = new Set(draft.edited);
    const batch = await analyzeBatch(
      draft,
      other,
      sheet,
      (i) => ({ ...launch, inputs: rowInputs(fields, defaults, edits, sheet, i, launch.chip, kernel.mixed) }),
      !!swap,
      alive,
      progress,
    );
    if (selected !== undefined) batch.index = selected;
    const pair = batch.rows[batch.index];
    if (!pair || !("after" in pair)) throw Error("The selected shape could not be reproduced.");
    return { ...pair, batch };
  }
  launch.inputs = Object.fromEntries(fields.map((f) => [f.name, read(f, defaults[f.name])]));
  if (other) return analyzePair(draft, other, launch, swap, alive);
  const after = await analyzeGrid(draft.file, kernel, draft.name, launch, alive);
  if (draft.revision) after.revision = draft.revision;
  return { after };
}
