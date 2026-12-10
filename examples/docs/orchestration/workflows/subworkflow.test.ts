// The child's approval parks the parent under `refund/approve`; resuming the parent from its waiting
// checkpoint resumes the child, so the child's lookup does not run again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./subworkflow.ts";

test("a workflow step pauses at the child's approval and resumes the child from the parent", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { parked, done, lookups } = await main();

  assert.equal(parked.status, "waiting");
  const waiting = (parked.output as { waiting: Record<string, unknown> }).waiting;
  assert.deepEqual(
    { kind: waiting.kind, nodeId: waiting.nodeId, approvalId: waiting.approvalId, path: waiting.path },
    { kind: "approval", nodeId: "refund", approvalId: "refund/approve", path: ["refund", "approve"] }
  );
  assert.equal(log.mock.calls[0]!.arguments[0], "waiting: refund/approve");

  assert.equal(done.status, "succeeded");
  assert.deepEqual(done.output, { ticket: "T-9", refund: { orderId: "A-1042", refunded: 120 } });
  assert.deepEqual(lookups, ["A-1042"]);
  const step = done.steps.find((item) => item.nodeId === "refund" && item.status === "succeeded")!;
  assert.equal(step.kind, "workflow");
  assert.equal(step.childRuns![0]!.workflowId, "refund-an-order");
  assert.equal(log.mock.calls[2]!.arguments[0], "order lookups: 1");
});
