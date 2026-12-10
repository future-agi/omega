// Round-robin assignment of readings to attempts, and the constraint each attempt receives.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bindConstraintPrompt, interpretationsFromEnumeration, selectInterpretation } from "@omega/core";
import { TASK, main } from "./interpretation.ts";

export const EXPECTED = [
  "asked for readings in 1 message; got 2",
  "attempt 0: Sort oldest signup first. (bound to the prompt)",
  "attempt 1: Sort newest signup first. (bound to the prompt)",
  "attempt 2: Sort oldest signup first. (bound to the prompt)",
  "unambiguous task: 0 readings, so nothing is bound"
];

test("attempts spread across the readings in order and wrap around", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines } = await main();
  assert.deepEqual(lines, EXPECTED);
});

test("the constraint names the ambiguity and the directive; one reading is not diversity", () => {
  const [reading] = interpretationsFromEnumeration(" sort order ", [" Sort oldest signup first. ", "B"]);
  const text = bindConstraintPrompt(reading!);
  assert.match(text, /COMMITTED INTERPRETATION — HARD BUILD CONSTRAINT/);
  assert.match(text, /\(the ambiguity: sort order\)/);
  assert.match(text, /→ Sort oldest signup first\.\n$/);
  assert.deepEqual(interpretationsFromEnumeration("sort order", ["only one"]), []);
  assert.throws(() => selectInterpretation({ interpretations: [], trialIndex: 0 }), /no interpretations/);
  assert.ok(TASK.length > 0);
});
