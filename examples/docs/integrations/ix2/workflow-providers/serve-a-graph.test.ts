// The graph provider: waits at the approval, survives a restart through its run store, records the
// approver through the approval call, resumes once, and refuses a second resume of the same checkpoint.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./serve-a-graph.ts";
import { main as output } from "./serve-a-graph-output.ts";

test("the approval is answered once, across a restart", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { waiting, done, again, records } = await output();
  assert.equal(waiting.status, "waiting");
  assert.equal(done.status, "succeeded");
  assert.equal(again.status, "failed");
  assert.match(String(again.output), /^Graph workflow checkpoint \S+ of run \S+ was already resumed by run \S+ \(invocation \S+\)\. A checkpoint is resumed once; resume the run that continued it instead\.$/);
  assert.deepEqual(records.map((record) => record.status), ["waiting", "succeeded"], "the refused resume stored nothing");
  assert.equal(records[1]!.metadata?.resumedFromRunId, records[0]!.id);
  const decisions = records[1]!.metadata?.approvalDecisions as Array<{ approver: string; approved: boolean }>;
  assert.deepEqual(decisions.map(({ approver, approved }) => ({ approver, approved })), [{ approver: "ana@example.com", approved: true }]);
  const review = records[1]!.run.steps.find((step) => step.nodeId === "review" && step.status === "succeeded");
  assert.equal((review?.output as { approvedBy?: string }).approvedBy, "ana@example.com");
  assert.equal(typeof main, "function");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "run: waiting at review",
    "approval: publish by ana@example.com",
    "resume after restart: succeeded: Echo: Sync is twice as fast.",
    "second resume: failed",
    "run store: waiting, succeeded"
  ]);
});
