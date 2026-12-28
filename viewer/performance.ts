import type { PipeCapture } from "../collector/pipe.ts";
import { union } from "./analysis.ts";
import type { Span } from "./trace.ts";
import { isTir } from "./tir.ts";
import type { Operator } from "./review-compare.ts";
import { hasSpecs, profile, publishedChips } from "../collector/source-settings.ts";

export interface Limits {
  cubeGflops: number;
  vectorGflops: number;
  bandwidthGBs: number;
  vectorFlops?: number;
  cubeFlops?: number;
  gmBytes?: number;
}
export interface Work {
  scope: string;
  traffic?: number;
  cube?: number;
  dtype?: string;
  gemms: number;
  mixed: boolean;
  launch: boolean;
  chip?: string;
  cubeGroup?: boolean;
  vectorCores?: number;
}
export const example: Limits = { cubeGflops: 4000, vectorGflops: 400, bandwidthGBs: 80 };
export const launchExample: Limits = { cubeGflops: 100000, vectorGflops: 10000, bandwidthGBs: 2000 };
export const launchWork: Work = { scope: "Per launch", gemms: 0, mixed: false, launch: true };
export function presetLimits(w: Work, chip: string): Limits | undefined {
  if (!hasSpecs(chip) || (w.mixed && w.dtype !== "float16" && w.dtype !== "bfloat16")) return;
  const { cores, cube, vector, hbm } = profile(chip);
  if (w.launch) return { cubeGflops: cube * 1000, vectorGflops: vector * 1000, bandwidthGBs: hbm };
  const groups = w.cubeGroup || w.mixed ? cores : cores * 2;
  return {
    cubeGflops: Math.round((cube * 1000) / cores),
    vectorGflops: Math.round((vector * 1000 * (w.vectorCores ?? 1)) / (cores * 2)),
    bandwidthGBs: Math.round(hbm / groups),
  };
}
export function defaultLimits(w: Work) {
  return (w.chip && presetLimits(w, w.chip)) || (w.launch ? launchExample : example);
}
export function checkLimits(x: unknown, w: Pick<Work, "launch">): Limits {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw Error("Expected a model settings object.");
  const a = x as Limits,
    keys = ["cubeGflops", "vectorGflops", "bandwidthGBs"];
  const optional = ["vectorFlops", ...(w.launch ? ["cubeFlops", "gmBytes"] : [])];
  for (const key of Object.keys(a))
    if (!keys.includes(key) && !optional.includes(key)) throw Error("Unexpected model setting " + key);
  for (const key of [...keys, ...optional]) {
    const n = a[key as keyof Limits];
    if (n === undefined && optional.includes(key)) continue;
    if (
      !Number.isSafeInteger(n) ||
      n === undefined ||
      n <= 0 ||
      n > (keys.includes(key) ? 1e9 : Number.MAX_SAFE_INTEGER)
    )
      throw Error("Enter a positive integer for " + key + ".");
  }
  return a;
}
export function operatorWork(f: Operator, traffic: number): Work {
  if (!isTir(f))
    return {
      traffic,
      scope: f.extraction ? "Per active block" : "Per task",
      mixed: false,
      launch: false,
      gemms: 0,
    };
  const gemms = f.steps.filter((s) => s.kind === "gemm");
  const typesById = new Map(f.buffers.map((b) => [b.id, b.dtype]));
  const types = new Set(gemms.flatMap((s) => s.reads.slice(0, 2).map((id) => typesById.get(id)!)));
  const dtype = types.size === 1 ? [...types][0] : "mixed";
  const count = gemms.reduce((n, s) => {
    const [m, cols, k] = s.dims!;
    return n + 2 * m * cols * k;
  }, 0);
  const cube =
    /^(bfloat16|float16|float32|float64)$/.test(dtype) && Number.isSafeInteger(count) ? count : undefined;
  return {
    traffic,
    scope: "Block " + f.block + " of " + f.blocks,
    chip: f.source?.chip,
    cubeGroup: f.source?.mode === "MixedKernel" || f.steps.some((step) => step.role === "Cube"),
    vectorCores: f.sids,
    mixed: gemms.length > 0,
    gemms: gemms.length,
    launch: false,
    dtype,
    cube,
  };
}
export function roofline(w: Work, raw: unknown, elapsedPs?: number) {
  const a = checkLimits(raw, w),
    c = w.cube ?? a.cubeFlops,
    v = a.vectorFlops,
    b = w.traffic ?? a.gmBytes;
  if (b !== undefined && (!Number.isSafeInteger(b) || b < 0))
    throw Error("GM volume is outside the safe integer range.");
  if (elapsedPs !== undefined && (!Number.isFinite(elapsedPs) || elapsedPs <= 0))
    throw Error("Invalid call duration.");
  const work = (c ?? 0) + (v ?? 0);
  if (!Number.isSafeInteger(work)) throw Error("Work is outside the safe integer range.");
  const exampleLimits = w.launch ? launchExample : example;
  const matches = (limit?: Limits) =>
    limit?.cubeGflops === a.cubeGflops &&
    limit.vectorGflops === a.vectorGflops &&
    limit.bandwidthGBs === a.bandwidthGBs;
  const illustrative = matches(exampleLimits);
  const preset = publishedChips.find((chip) => matches(presetLimits(w, chip)));
  const costs = [
    ...(b ? [{ resource: "GM", ns: b / a.bandwidthGBs }] : []),
    ...(c ? [{ resource: "Cube", ns: c / a.cubeGflops }] : []),
    ...(v ? [{ resource: "Vector", ns: v / a.vectorGflops }] : []),
  ].sort((a, b) => b.ns - a.ns);
  const ns = costs[0]?.ns;
  const common = {
    scope: w.scope,
    preset,
    illustrative,
    cubeFlops: c,
    vectorFlops: v,
    gmBytes: b,
    costs,
    minimumNs: ns,
    counted: c && v ? "GEMM + Vector" : c ? "GEMM only" : v ? "Vector only" : "No FLOP count",
    excluded:
      w.mixed && !c
        ? "Unsupported or mixed GEMM input types"
        : w.mixed && !v
          ? "Vector work not counted"
          : undefined,
  };
  if (!work || !b) return { ...common, plot: null };
  const mathTime = Math.max((c ?? 0) / a.cubeGflops, (v ?? 0) / a.vectorGflops);
  const intensity = work / b,
    peak = work / mathTime / 1000,
    ridge = (peak * 1000) / a.bandwidthGBs;
  const ceiling = work / ns / 1000;
  const achieved = w.launch && elapsedPs ? work / elapsedPs : undefined;
  const limiting = costs.filter((t) => Math.abs(t.ns - ns) < 1e-10 * ns).map((t) => t.resource);
  const crossover =
    limiting.length === 1 && costs.length > 1
      ? { resource: costs[1].resource, ns: costs[1].ns, reduction: 1 - costs[1].ns / ns }
      : undefined;
  return {
    ...common,
    plot: {
      intensity,
      peak,
      ridge,
      ceiling,
      limiting,
      crossover,
      achieved,
      above: achieved !== undefined && achieved > ceiling,
    },
  };
}

export function timelineShares(file?: PipeCapture) {
  if (!file?.durationPs || file.format !== "kernel-pipeline/pipe-0.1") return [];
  const groups = new Map<string, Map<string, Span[]>>();
  for (const r of file.records) {
    if (r.marker) continue;
    if (!groups.has(r.core)) groups.set(r.core, new Map());
    const lane = groups.get(r.core)!;
    if (!lane.has(r.pipe)) lane.set(r.pipe, []);
    lane.get(r.pipe)!.push([r.begin, r.end]);
  }
  return [...groups].map(([core, lanes]) => {
    const pipes = [...lanes]
      .map(([pipe, ranges]) => {
        const ps = union(ranges).reduce((n, [a, b]) => n + b - a, 0);
        return { pipe, ps, fraction: ps / file.durationPs! };
      })
      .sort((a, b) => b.ps - a.ps);
    const engine = core.endsWith(".cubecore") ? "CUBE" : "VECTOR";
    return { core, engine, fraction: pipes.find((p) => p.pipe === engine)?.fraction, pipes };
  });
}
