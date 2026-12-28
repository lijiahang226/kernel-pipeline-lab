import type { Action } from "../viewer/tir.ts";

export type Stage = { scope: number; iteration: number; stage: number; offset: boolean; explicit: boolean };

export function stageOrder(steps: Action[], stages: (Stage | undefined)[]) {
  const manual = steps.some((op) => op.flags?.length);
  for (let first = 0; first < steps.length; ) {
    const current = stages[first];
    if (!current) {
      first++;
      continue;
    }
    let end = first + 1;
    while (end < steps.length && stages[end]?.scope === current.scope) end++;
    const list = stages.slice(first, end) as Stage[];
    if (list.some((x) => x.explicit)) {
      const members = list.map(({ iteration, stage }, i) => {
        const s = steps[first + i];
        s.stage = stage;
        s.wave = iteration + stage;
        return s;
      });
      // Keep the older iteration first on a wave tie. Never reverse an existing storage hazard.
      for (let i = 1; i < members.length; i++) {
        const s = members[i];
        for (let j = 0; j < i; j++) {
          const prev = members[j];
          if (prev.wave! <= s.wave!) continue;
          if (manual)
            throw Error("Python L" + s.line + " · Manual flags cannot be combined with stage reordering.");
          const conflict =
            prev.writes.some((id) => s.reads.includes(id) || s.writes.includes(id)) ||
            s.writes.some((id) => prev.reads.includes(id));
          if (conflict)
            throw Error(
              "Python L" +
                s.line +
                " · Stage offset crosses a storage dependency at L" +
                prev.line +
                ". Check explicit buffer versions.",
            );
        }
      }
      members.sort((a, b) => a.wave! - b.wave!);
      steps.splice(first, members.length, ...members);
    }
    first = end;
  }
}
