// Tests the "In code" variation of "Run an experiment": runExperiment scores each version by running
// the eval suite through the real OpenAI provider code, against recorded responses in its wire
// format (in-code-output.ts). Each request must carry the version's instructions and the case input.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as withRecordedAnswers } from "./in-code-output.ts";
import { main } from "./in-code.ts";

test("in code: the evaluator runs the suite per version, and the winner is proposed", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: outcome, requests } = await withRecordedAnswers();
  assert.equal(requests.length, 9, "three cases for each of three versions");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "photo-rule: 1.000 (3/3 cases passed)",
    "short-policy: 0.833 (2/3 cases passed)",
    "baseline: 0.889",
    "propose specs/photo-rule.agent.json; roll back to current"
  ]);
  assert.equal(outcome.retainProposal?.applied, false);
  assert.ok(Math.abs((outcome.retainProposal?.improvement ?? 0) - 1 / 9) < 1e-9);
  assert.equal(typeof main, "function");
});
