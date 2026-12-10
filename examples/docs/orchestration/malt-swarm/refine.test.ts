// Round 1: the checker fails the creator's draft, so the editor sees the task, the draft and both
// verdicts and revises it. Round 2: both verifiers pass the revision, so it is the verified answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./refine.ts";

test("creator drafts, a failed verdict sends the draft to the refiner, round 2 verifies it", async () => {
  const result = await main();
  assert.equal(result.text, "The sum of 17 and 25 is 42.");
  assert.equal(result.final, "verified");
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.rounds, [
    {
      round: 1,
      draft: "The sum of 17 and 25 is 41.",
      verdicts: [
        { agentId: "checker", verdict: "fail", issues: ["17 + 25 is 42."] },
        { agentId: "reader", verdict: "pass", issues: [] }
      ],
      refined: "The sum of 17 and 25 is 42."
    },
    {
      round: 2,
      draft: "The sum of 17 and 25 is 42.",
      verdicts: [
        { agentId: "checker", verdict: "pass", issues: [] },
        { agentId: "reader", verdict: "pass", issues: [] }
      ]
    }
  ]);
  assert.deepEqual(result.calls, ["writer", "checker", "reader", "editor", "checker", "reader"]);
  assert.equal(result.finalSession, "math/malt-swarm/refiner-r1");
  assert.deepEqual(result.editorSaw, {
    protocol: "omega-malt-swarm/v1",
    stage: "refine",
    round: 1,
    task: "What is 17 + 25?",
    draft: "The sum of 17 and 25 is 41.",
    verdicts: [
      { label: "verifier-1", agentId: "checker", verdict: "fail", issues: ["17 + 25 is 42."] },
      { label: "verifier-2", agentId: "reader", verdict: "pass", issues: [] }
    ]
  });
});
