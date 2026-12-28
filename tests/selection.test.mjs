import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inspectPython } from "../collector/python.ts";
import { analyzePair } from "../collector/source-pair.ts";
import { agentBrief } from "../viewer/brief.ts";
import { selectBar } from "../viewer/selection.ts";
import { matchShape } from "../viewer/navigation.ts";

test("Shape search · bare numbers match values, # selects an ordinal", () => {
  assert.equal(matchShape("rows3=13 · ids=[0,73]", "3", 2), false);
  assert(matchShape("rows3=13 · ids=[0,73]", "73", 2));
  assert(matchShape("rows3=13 · ids=[0,73]", "#3", 2));
  assert(matchShape("rounds=3", "rounds=3", 0));
  assert(!matchShape("rounds=32", "rounds=3", 0));
});

test("Compare · retain the selected side and Vector instruction without reversing estimates", async () => {
  const code = readFileSync(new URL("../examples/vector.py", import.meta.url), "utf8");
  const { before, after } = await analyzePair(
    { file: inspectPython("\n" + code), name: "first.py", revision: "1".repeat(40) },
    { file: inspectPython(code), name: "second.py", revision: "2".repeat(40) },
    { chip: "Ascend 950DT", block: 0, inputs: {} },
  );
  const state = { view: "Compare", index: 0 };
  const brief = () =>
    JSON.parse(
      agentBrief(after, JSON.parse(JSON.stringify(state)), before)
        .split("\x60\x60\x60json\n")[1]
        .split("\n\x60\x60\x60")[0],
    );
  assert.equal(brief().selectedOperation, undefined);
  const index = before.steps.findIndex((s) => s.programs);
  const selection = selectBar(state, "Before", before, index);
  selection.instruction = 4;
  selection.vectorLane = 0;
  assert.equal(selectBar(state, "Before", before, index), selection);
  const a = brief();
  assert.equal(a.activeView, "Compare");
  assert.equal(a.selectedOperation.side, "Before");
  assert.equal(a.selectedOperation.sourceSha256, before.sha256);
  assert.equal(a.selectedOperation.revision, "1".repeat(40));
  assert.equal(a.selectedOperation.pythonLine, before.steps[index].line);
  assert.equal(a.vector.selected, 5);
  assert.equal(a.reportSide, "After");
  selectBar(state, "After", after, index);
  const b = brief();
  assert.equal(b.selectedOperation.side, "After");
  assert.equal(b.selectedOperation.sourceSha256, after.sha256);
  assert.equal(b.selectedOperation.pythonLine, a.selectedOperation.pythonLine - 1);
  assert.equal(b.vector.selected, 1);
  assert.deepEqual(a.comparison.estimates, b.comparison.estimates);
  state.compare.sha256 = before.sha256;
  assert.equal(brief().selectedOperation, undefined);
  assert.equal(brief().vector, undefined);
});
