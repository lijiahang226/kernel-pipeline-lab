import type { VectorFocus } from "./vector-pane.ts";
import type { Tir } from "./tir.ts";

type Selection = VectorFocus & {
  side: "Before" | "After";
  index: number;
  sha256: string;
};

export type CompareState = {
  compare?: Selection;
  compareZoom?: number;
  compareCritical?: boolean;
};

export function selectedSource(s: CompareState, before: Tir, after: Tir) {
  const pick = s.compare;
  if (!pick || !Number.isInteger(pick.index)) return;
  const f = pick.side === "Before" ? before : pick.side === "After" ? after : undefined;
  if (!f || f.sha256 !== pick.sha256 || !f.steps[pick.index]) return;
  return { f, pick };
}

export function selectBar(s: CompareState, side: Selection["side"], f: Tir, index: number) {
  const old = s.compare;
  if (old?.side === side && old.index === index && old.sha256 === f.sha256) return old;
  return (s.compare = { side, index, sha256: f.sha256 });
}
