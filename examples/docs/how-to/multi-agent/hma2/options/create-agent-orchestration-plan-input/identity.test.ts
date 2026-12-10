// planId and createdAt fix the plan's id; conversationId goes on every message and on the receipt;
// the initiator defaults to the first operator or integrator; metadata is part of the id.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAgentOrchestrationPlan,
  createAgentOrchestrationReceipt,
  createAgentOrchestrationTrace
} from "@omega/core";
import { main } from "./identity.ts";

test("planId names the plan; without it, the id is derived from the plan's content", async () => {
  const { pinned, derived } = await main();
  assert.equal(pinned.planId, "release-2-4-0");
  assert.match(derived.planId, /^agent-orchestration-[0-9a-f]{16}$/);
  // The derived id repeats for the same input, and changes with createdAt or metadata.
  const input = {
    objective: derived.objective,
    participants: derived.participants,
    workItems: [{ id: "draft", title: "Draft", objective: "Draft.", ownerId: "agent:writer" }]
  };
  const again = createAgentOrchestrationPlan({ ...input, createdAt: derived.createdAt });
  const later = createAgentOrchestrationPlan({ ...input, createdAt: "2026-09-25T09:00:01.000Z" });
  const tagged = createAgentOrchestrationPlan({ ...input, createdAt: derived.createdAt, metadata: { a: 1 } });
  assert.equal(again.planId, derived.planId);
  assert.notEqual(later.planId, derived.planId);
  assert.notEqual(tagged.planId, derived.planId);
  // The id prefixes every task, message and commitment the plan makes.
  assert.equal(pinned.tasks[0]!.id, "task_release-2-4-0_draft");
  assert.equal(pinned.objective, "Ship the 2.4.0 release notes.");
  assert.deepEqual(pinned.metadata, { team: "docs" });
});

test("conversationId is carried on the delegation messages, the trace and the receipt", async () => {
  const { pinned, derived } = await main();
  assert.equal(pinned.delegationMessages[0]!.conversationId, "thread-2-4-0");
  const trace = createAgentOrchestrationTrace(pinned);
  assert.equal(trace.conversationId, "thread-2-4-0");
  const receipt = createAgentOrchestrationReceipt({ plan: pinned, trace });
  assert.equal(receipt.conversationId, "thread-2-4-0");
  assert.equal(derived.delegationMessages[0]!.conversationId, undefined);
});

test("the initiator defaults to the first operator or integrator, even when listed second", async () => {
  const { derived, startedByWriter } = await main();
  assert.equal(derived.initiator.id, "agent:lead");
  assert.equal(derived.delegationMessages[0]!.from.id, "agent:lead");
  assert.equal(startedByWriter.initiator.id, "agent:writer");
  assert.equal(startedByWriter.tasks[0]!.from.id, "agent:writer");
  // With neither role present, the first participant starts the plan.
  const flat = createAgentOrchestrationPlan({
    objective: "x",
    participants: [
      { endpoint: { id: "agent:a", kind: "agent" }, role: "owner" },
      { endpoint: { id: "agent:b", kind: "agent" }, role: "reviewer" }
    ],
    workItems: [{ id: "w", title: "W", objective: "W.", ownerId: "agent:a" }]
  });
  assert.equal(flat.initiator.id, "agent:a");
});

test("a plan needs at least one participant and one work item", () => {
  const base = { objective: "x", participants: [{ id: "agent:a", kind: "agent" as const }] };
  assert.throws(() => createAgentOrchestrationPlan({ ...base, participants: [], workItems: [] }), {
    message: "Agent orchestration requires at least one participant."
  });
  assert.throws(() => createAgentOrchestrationPlan({ ...base, workItems: [] }), {
    message: "Agent orchestration requires at least one work item."
  });
});
