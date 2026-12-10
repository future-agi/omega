// successCriteria, allowedTools and budget go onto the item's task (and the criteria onto its
// delegation message); priority sets the message priority, with `low` sent as `normal`; metadata
// stays on the work item; the receipt checks none of them.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAgentOrchestrationProgressEvents,
  createAgentOrchestrationReceipt,
  createAgentOrchestrationTrace
} from "@omega/core";
import { main } from "./task.ts";

test("successCriteria, allowedTools and budget are copied onto the task", async () => {
  const { plan } = await main();
  const [task] = plan.tasks;
  assert.deepEqual(task!.successCriteria, ["Every merged PR is listed once."]);
  assert.deepEqual(task!.allowedTools, ["read_file", "write_file"]);
  assert.deepEqual(task!.budget, { maxModelCalls: 20, maxDurationMs: 600_000 });
  const content = plan.delegationMessages[0]!.content as { successCriteria: string[] };
  assert.deepEqual(content.successCriteria, ["Every merged PR is listed once."]);
  // An item with no allowedTools gets no allowedTools field on its task.
  assert.equal(plan.tasks[1]!.allowedTools, undefined);
});

test("priority: urgent and high keep their level on the message; low is sent as normal", async () => {
  const { plan } = await main();
  assert.deepEqual(plan.delegationMessages.map((message) => message.priority), ["urgent", "normal"]);
  assert.deepEqual(plan.tasks.map((task) => task.metadata?.priority), ["urgent", "low"]);
  assert.equal(plan.workItems[1]!.priority, "low");
});

test("metadata stays on the work item; it is not copied to the task or the message", async () => {
  const { plan } = await main();
  assert.deepEqual(plan.workItems[0]!.metadata, { jira: "DOC-240" });
  assert.equal(plan.tasks[0]!.metadata?.jira, undefined);
  assert.equal(plan.delegationMessages[0]!.metadata?.jira, undefined);
});

test("the receipt enforces none of them: recorded work passes whatever the budget says", async () => {
  const { plan } = await main();
  const trace = createAgentOrchestrationTrace(plan);
  const done = ["draft", "tidy"].flatMap((workItemId) =>
    createAgentOrchestrationProgressEvents({
      plan,
      workItemId,
      status: "merged",
      reviewedById: "agent:writer",
      learnedMemoryRefs: ["memory:notes"]
    })
  );
  const events = [...trace.events, ...done];
  const receipt = createAgentOrchestrationReceipt({ plan, trace: { ...trace, events } });
  assert.equal(receipt.status, "ready");
});
