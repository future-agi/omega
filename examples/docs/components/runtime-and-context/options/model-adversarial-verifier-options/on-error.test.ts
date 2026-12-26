// ModelAdversarialVerifierOptions: a reply is accepted only on `VERDICT: CORRECT`; any other verdict refutes
// the answer, with its FLAW line or a stock one, and a reply without a verdict is no judgement. A model call
// that throws accepts the answer by default, and refuses it with `onError: "block"`. The prompt carries the
// task, the claim, the evidence and the approval rejections; toolCalls is for a verifier of your own and is not in it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { INPUT, main } from "./on-error.ts";

test("replies, errors and onError", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, prompt } = await main();
  assert.deepEqual(lines, [
    "replies CORRECT            accept true, likely_correct",
    "replies WRONG              accept false, likely_wrong: Finance was never told the answer.",
    "replies without a verdict  accept false, uncertain: The independent verifier could not confirm the task is fully and verifiably solved.",
    "model call throws          accept true, uncertain",
    "throws, onError block      accept false, uncertain: adversarial verifier errored (fail-closed)"
  ]);
  for (const text of [INPUT.task, INPUT.claimedSolution, INPUT.evidence!, "HOST-RECORDED APPROVAL REJECTIONS", '"toolName":"send_email"']) {
    assert.ok(prompt.includes(text), `prompt carries ${text}`);
  }
  assert.ok(!prompt.includes("calculator\",\"readOnly"), "toolCalls are not in the prompt");
});

test("turnEvidence adds the host's test commands and diff to the prompt", async () => {
  const { createModelAdversarialVerifier } = await import("@omega/core");
  let prompt = "";
  const verifier = createModelAdversarialVerifier({ generate: async (p) => ((prompt = p), "VERDICT: CORRECT") });
  await verifier.verify({
    task: "Fix the failing total test.",
    claimedSolution: "Fixed the rounding in total().",
    turnEvidence: {
      redGreen: { failingCommand: "npm test -- total", passingCommand: "npm test" },
      workspaceDiff: "- return Math.floor(sum)\n+ return Math.round(sum)"
    }
  });
  assert.ok(prompt.includes("HOST-RECORDED TURN EVIDENCE"));
  assert.ok(prompt.includes('Failed before the run\'s first workspace edit: "npm test -- total"'));
  assert.ok(prompt.includes("WORKSPACE DIFF:\n- return Math.floor(sum)"));
});
