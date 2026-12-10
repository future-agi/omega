// The first run stops at the approval step with status `waiting`; resuming with the decision runs
// only what comes after it, and the branch follows the decision.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./approval.ts";

test("the run waits at the approval step and the resume continues from it", async () => {
  const { waiting, resumed, actions } = await main();

  assert.equal(waiting.status, "waiting");
  const checkpoint = waiting.checkpoints.at(-1)!;
  assert.equal(checkpoint.phase, "waiting");
  assert.deepEqual(checkpoint.nextNodeIds, ["approval"]);
  const pending = (waiting.output as { waiting: Record<string, unknown> }).waiting;
  assert.deepEqual(
    { kind: pending.kind, nodeId: pending.nodeId, approvalId: pending.approvalId, reason: pending.reason },
    {
      kind: "approval",
      nodeId: "approval",
      approvalId: "release-approval",
      reason: "A release manager signs off before anything ships."
    }
  );

  assert.equal(resumed.status, "succeeded");
  assert.notEqual(resumed.id, waiting.id, "a resume is a new run with its own id");
  // The draft ran once, before the wait; the resume ran the approval, then the approved branch.
  assert.deepEqual(actions, ["draft_notes 2.4.0", "publish_release 2.4.0"]);
  const approval = resumed.steps.find((s) => s.nodeId === "approval" && s.status === "succeeded")!;
  const decided = approval.output as { approved: boolean; reason: string };
  assert.deepEqual({ approved: decided.approved, reason: decided.reason }, { approved: true, reason: "Ship it." });
  assert.equal(resumed.steps.some((step) => step.nodeId === "hold"), false);
});
