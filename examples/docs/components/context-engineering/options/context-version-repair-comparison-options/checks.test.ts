// The effect of each ContextVersionRepairComparisonOptions field on the checks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./checks.ts";

test("each limit turns its check to failed; the identity switches turn a failure into a warning", async () => {
  const result = await main();
  const expect = (statuses: string[]) => [
    "agent_identity", "workspace_identity", "session_identity", "freshness",
    "token_budget", "omitted_context", "ref_coverage", "context_state_change"
  ].map((kind, index) => `${kind}: ${statuses[index]}`);

  // Defaults: a new session and more tokens are warnings, a dropped ref is a warning, and one more
  // omitted record than the baseline fails (maxOmitted defaults to the baseline's count, 0).
  assert.deepEqual(result.defaults, expect(["passed", "passed", "warning", "passed", "warning", "failed", "warning", "passed"]));
  // Explicit limits: 9 tokens > 5, 1 added ref < 2 and 1 removed > 0, a session change is required
  // to fail, and maxOmitted 1 lets the omitted record pass.
  assert.deepEqual(result.limits, expect(["passed", "passed", "failed", "passed", "failed", "passed", "failed", "passed"]));
  // Another agent in another workspace fails both identity checks by default...
  assert.deepEqual(result.otherAgent, expect(["failed", "failed", "warning", "passed", "passed", "passed", "passed", "passed"]));
  // ...and only warns when they are not required.
  assert.deepEqual(result.otherAgentAllowed, expect(["warning", "warning", "warning", "passed", "passed", "passed", "passed", "passed"]));
  assert.equal(result.generatedAt, "2026-01-04T00:00:00.000Z");
});
