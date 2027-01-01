import { expect, it } from "vitest";
import type { TuiMessage } from "./types.js";
import { workBeforeAnswer } from "./work-before-answer.js";

const row = (id: string, role: TuiMessage["role"] = "system"): TuiMessage => ({
  id,
  role,
  text: id,
});
const ids = (...rows: readonly TuiMessage[]) => workBeforeAnswer(rows).map(({ id }) => id);

it("leaves the row about the work above the answer that came out of it, and never puts it below", () => {
  const once = row("run-once-1"),
    closed = row("run-closed-1"),
    words = row("a-run-1", "assistant"),
    answer = row("a-final-1", "assistant"),
    after = row("checks-1");
  expect(ids(closed, answer)).toEqual(["run-closed-1", "a-final-1"]);
  // Words that came before the steps were over keep their place, too. Only the hint that is said once answers nothing and comes last.
  expect(ids(once, closed, words, answer, after)).toEqual([
    "run-closed-1",
    "a-run-1",
    "a-final-1",
    "run-once-1",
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
  const closed = (text: string, work?: TuiMessage["work"]): TuiMessage => ({
    ...row("run-closed-1"),
    text,
    ...(work === undefined ? {} : { work }),
  });
  const texts = (...rows: readonly TuiMessage[]) => workBeforeAnswer(rows).map(({ text }) => text);
  expect(texts(closed("✓ 9s · changed login.ts · 14 tests pass"), answer)).toEqual([
    "9s · changed login.ts",
    "a-final-1",
  ]);
  expect(texts(closed("✓ Tests pass"), answer)).toEqual(["a-final-1"]);
  expect(texts(closed("✓ Tests pass"), row("a-final-1", "assistant"))).toEqual([
    "✓ Tests pass",
    "a-final-1",
  ]);
  // With its numbers the row stays, without the claim.
  const work = { run: 1, since: 0, ms: 9_000, commands: 1, proof: "14 tests pass" };
  const [shown] = workBeforeAnswer([closed("✓ Tests pass", work), answer]);
  expect(shown).toMatchObject({ text: "", work: { commands: 1 } });
  expect(shown?.work).not.toHaveProperty("proof");
});
