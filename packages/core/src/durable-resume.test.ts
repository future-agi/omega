import { describe, expect, it } from "vitest";
import {
  mergeOmegaDurableTaskJournalRecord,
  normalizeOmegaDurableTaskJournalRecord,
} from "./durable-task-journal-store.js";
import {
  assertWorkflowGraphUnchanged,
  workflowGraphFingerprint,
  type AgentWorkflow,
} from "./workflow-graph-fingerprint.js";

const record = (status: "failed" | "started") =>
  normalizeOmegaDurableTaskJournalRecord({
    taskId: "task-1",
    epochId: "epoch-1",
    stepId: "step-1",
    idempotencyKey: "task-1:step-1",
    stepKind: "activity",
    status,
    input: { value: "one" },
    ...(status === "failed"
      ? { error: "stopped before the activity started", metadata: { toolNeverStarted: true } }
      : { metadata: { journalReclaimOf: "claim-1" } }),
  });

describe("durable work resume gates", () => {
  it("reclaims a failed step only when its effect was confirmed absent", () => {
    const failed = record("failed");
    const resumed = mergeOmegaDurableTaskJournalRecord(failed, record("started"));
    expect(resumed.status).toBe("started");
    expect(resumed.idempotencyKey).toBe(failed.idempotencyKey);
  });

  it("refuses a waiting workflow reply under a changed graph", () => {
    const original: AgentWorkflow = {
      id: "reply-flow",
      name: "Reply flow",
      entryNodeIds: ["ask"],
      outputNodeId: "done",
      nodes: [
        { id: "ask", kind: "input" },
        { id: "done", kind: "output", config: { inputFrom: "input.reply" } },
      ],
      edges: [{ id: "ask-done", source: "ask", target: "done" }],
    };
    const checkpoint = { id: "checkpoint-1", graphFingerprint: workflowGraphFingerprint(original) };
    const changed = {
      ...original,
      nodes: original.nodes.map((node) =>
        node.id === "done" ? { ...node, config: { inputFrom: "input.other" } } : node,
      ),
    };
    expect(() => assertWorkflowGraphUnchanged(changed, checkpoint, false, false)).toThrow(
      /workflow graph changed/i,
    );
  });
});
