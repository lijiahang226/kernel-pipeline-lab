import type { Field, Kernel, SourceFile } from "./python.ts";
import { analyzeGrid, type Launch } from "./source.ts";
import { checkScope } from "../viewer/review-compare.ts";

export type SourceSide = { name: string; file: SourceFile; id?: string; index?: number; revision?: string };
export type BoundField = Field & { left?: string; right?: string };

export function bindFields(a: Field[], b: Field[]): BoundField[] {
  const unique = (fields: Field[], name: string) => {
    const matches = fields.filter((f) => f.name.toLowerCase() === name.toLowerCase());
    if (matches.length === 1) return matches[0];
  };
  const bound: BoundField[] = a.map((f) => {
    const g = b.find((t) => t.name === f.name) ?? (unique(a, f.name) && unique(b, f.name));
    if (g && g.kind !== f.kind)
      throw Error("Different input types for " + f.name + ". Choose compatible kernels.");
    const field: BoundField = { ...f, initial: f.initial ?? g?.initial, left: f.name, right: g?.name };
    if (g?.axis) field.axis = true;
    if (g?.controlShape && !field.controlShape) field.controlShape = g.controlShape;
    if (g?.stride && !field.stride) field.stride = g.stride;
    if (
      field.axis ||
      (g?.stride &&
        f.stride &&
        (g.stride.width !== f.stride.width ||
          g.stride.inner !== f.stride.inner ||
          g.stride.factor !== f.stride.factor))
    )
      delete field.stride;
    return field;
  });
  for (const g of b) if (!bound.some((x) => x.right === g.name)) bound.push({ ...g, right: g.name });
  return bound;
}

export async function analyzePair(
  left: SourceSide,
  right: SourceSide,
  launch: Launch,
  swap = false,
  alive = () => true,
) {
  const a = left.file.kernels[left.index ?? 0],
    b = right.file.kernels[right.index ?? 0];
  if (a.name !== b.name) throw Error("Select the same kernel in both files.");
  const fields = bindFields(a.fields, b.fields);
  async function run(side: SourceSide, k: Kernel, key: "left" | "right") {
    const inputs = Object.fromEntries(
      fields.filter((f) => f[key]).map((f) => [f[key]!, launch.inputs[f.name]]),
    );
    try {
      const report = await analyzeGrid(
        side.file,
        k,
        side.name,
        { ...launch, inputs, shared: launch.inputs },
        alive,
      );
      if (!report.source?.grid) throw Error("This kernel has operations without a timing model.");
      if (side.revision) report.revision = side.revision;
      return report;
    } catch (e) {
      throw Error(
        ((key === "left") !== swap ? "Before" : "After") + " · " + side.name + " · " + (e as Error).message,
        { cause: e },
      );
    }
  }
  const first = await run(left, a, "left");
  if (!alive()) throw Error("Analysis cancelled.");
  const second = await run(right, b, "right");
  checkScope(first, second);
  return swap ? { before: second, after: first } : { before: first, after: second };
}
