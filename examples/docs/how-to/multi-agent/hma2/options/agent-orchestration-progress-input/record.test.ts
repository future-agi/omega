// What each field of a progress call records, and which receipt checks it clears.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentOrchestrationProgressEvents } from "@omega/core";
import { issuesAfter, main, plan } from "./record.ts";

const kinds = (events: readonly { kind: string; metadata?: { phase?: unknown } }[]) =>
  events.map((event) => `${event.kind}/${String(event.metadata?.phase)}`);

test("both items recorded: every check passes", async () => {
  const { issues } = await main();
  assert.deepEqual(issues, []);
});

test("merged records completion, the commitment, the review, the merge and the learning", async () => {
  const { crash } = await main();
  assert.deepEqual(kinds(crash), [
    "agent.task.completed/synchronize",
    "agent.commitment.updated/synchronize",
    "agent.message.sent/review",
    "agent.message.sent/integrate",
    "agent.message.sent/consolidate"
  ]);
  assert.ok(crash.every((event) => event.timestamp === "2026-09-25T10:00:00.000Z"));
  assert.deepEqual(crash[0]!.task?.metadata?.actualEvidenceRefs, ["pr/101"]);
});

test("completed stops before integration: merge_missing, unless mergedById is given", () => {
  const plain = createAgentOrchestrationProgressEvents({ plan, workItemId: "typo", status: "completed",
    reviewedById: "agent:qa", learnedMemoryRefs: ["memory:typo"] });
  assert.ok(issuesAfter(plain).includes("merge_missing:typo"));
  // The example's typo call adds mergedById, which records the merge from that participant.
  return main().then(({ typo }) => {
    const merge = typo.find((event) => event.metadata?.phase === "integrate");
    assert.equal(merge?.message?.from.id, "agent:lead");
  });
});

test("reviewedById records a review for an item that has no reviewer of its own", async () => {
  const { typo } = await main();
  const review = typo.find((event) => event.metadata?.phase === "review");
  assert.equal(review?.message?.from.id, "agent:qa");
  const unreviewed = createAgentOrchestrationProgressEvents({ plan, workItemId: "typo", status: "merged",
    learnedMemoryRefs: ["memory:typo"] });
  assert.ok(issuesAfter(unreviewed).includes("review_missing:typo"));
});

test("failed fails the item and its commitment, and still sends a rejected review", () => {
  const failed = createAgentOrchestrationProgressEvents({ plan, workItemId: "crash", status: "failed" });
  assert.equal(failed[0]!.task?.status, "failed");
  assert.equal(failed[1]!.commitment?.status, "failed");
  assert.equal((failed[2]!.message?.content as { status: string }).status, "rejected");
  const issues = issuesAfter(failed).filter((issue) => issue.endsWith(":crash"));
  // A rejected review does not satisfy the review gate, so review_missing remains among the blockers.
  assert.deepEqual(issues, [
    "commitment_open:crash",
    "work_failed:crash",
    "work_unfinished:crash",
    "review_missing:crash",
    "merge_missing:crash",
    "expected_evidence_missing:crash"
  ]);
});

test("a failed record stays in the trace: recording the item as merged later does not clear it", () => {
  const failed = createAgentOrchestrationProgressEvents({ plan, workItemId: "typo", status: "failed" });
  const retried = createAgentOrchestrationProgressEvents({ plan, workItemId: "typo", status: "merged",
    reviewedById: "agent:qa", learnedMemoryRefs: ["memory:typo"] });
  const issues = issuesAfter([...failed, ...retried]).filter((issue) => issue.endsWith(":typo"));
  assert.deepEqual(issues, ["work_failed:typo"]);
  assert.deepEqual(issuesAfter(retried).filter((issue) => issue.endsWith(":typo")), []);
});

test("learnedMemoryRefs clear learning_consolidation_missing", () => {
  const merged = createAgentOrchestrationProgressEvents({ plan, workItemId: "crash", status: "merged",
    evidenceRefs: ["pr/101"] });
  assert.ok(issuesAfter(merged).includes("learning_consolidation_missing:crash"));
});

test("metadata is added to the completion event; a key it shares with the event overrides it", async () => {
  const { typo } = await main();
  assert.equal(typo[0]!.metadata?.runId, "run-7");
  const misfiled = createAgentOrchestrationProgressEvents({ plan, workItemId: "typo", status: "completed",
    metadata: { workItemId: "crash" } });
  assert.equal(misfiled[0]!.metadata?.workItemId, "crash", "the completion now counts for crash");
});

test("an unknown work item id throws", () => {
  assert.throws(
    () => createAgentOrchestrationProgressEvents({ plan, workItemId: "crahs", status: "merged" }),
    { message: "Unknown orchestration work item: crahs" }
  );
});
