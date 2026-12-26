import { expect, it } from "vitest";
import type { TuiMessage } from "./types.js";
import { workBelowAnswer } from "./work-below-answer.js";

const row = (id: string, role: TuiMessage["role"] = "system"): TuiMessage => ({
  id,
  role,
  text: id,
});
const ids = (...rows: readonly TuiMessage[]) => workBelowAnswer(rows).map(({ id }) => id);

it("puts the row about the work under the answer, and leaves the rest where it is", () => {
  const once = row("run-once-1"),
    closed = row("run-closed-1"),
    words = row("a-run-1", "assistant"),
    answer = row("a-final-1", "assistant"),
    after = row("checks-1");
  expect(ids(closed, answer)).toEqual(["a-final-1", "run-closed-1"]);
  expect(ids(once, closed, words, answer, after)).toEqual([
    "a-run-1",
    "a-final-1",
    "run-once-1",
    "run-closed-1",
    "checks-1",
  ]);
  // Stopped work ends with the row alone, and a row of a long run stays above what follows it.
  expect(ids(closed)).toEqual(["run-closed-1"]);
  expect(ids(closed, after)).toEqual(["run-closed-1", "checks-1"]);
  expect(ids(row("run-time-1"), answer)).toEqual(["run-time-1", "a-final-1"]);
  expect(ids()).toEqual([]);
});

it("claims no success beside something that is still open", () => {
  const answer: TuiMessage = { ...row("a-final-1", "assistant"), stillOpen: true };
  const closed = (text: string): TuiMessage => ({ ...row("run-closed-1"), text });
  const texts = (...rows: readonly TuiMessage[]) => workBelowAnswer(rows).map(({ text }) => text);
  expect(texts(closed("✓ 9s · changed login.ts · 14 tests pass"), answer)).toEqual([
    "a-final-1",
    "9s · changed login.ts",
  ]);
  expect(texts(closed("✓ Tests pass"), answer)).toEqual(["a-final-1"]);
  expect(texts(closed("✓ Tests pass"), row("a-final-1", "assistant"))).toEqual([
    "a-final-1",
    "✓ Tests pass",
  ]);
});
