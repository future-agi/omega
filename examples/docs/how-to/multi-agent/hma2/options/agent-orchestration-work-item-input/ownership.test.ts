// An owner or reviewer id that names no participant, or a dependency that names no item, blocks the
// divide gate; title and objective become the task, the delegation and the commitment.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./ownership.ts";

test("owners, reviewers and dependencies that resolve pass the divide gate", async () => {
  const { good } = await main();
  assert.equal(good.divide, "passed");
  assert.deepEqual(good.issues, []);
});

test("an id that names no participant or no work item blocks the divide gate", async () => {
  const { typos } = await main();
  assert.equal(typos.divide, "blocked");
  assert.deepEqual(typos.issues, [
    "Work item draft is assigned to unknown owner agent:writter.",
    "Work item announce is assigned to unknown reviewer agent:edtor.",
    "Work item announce depends on unknown work item drafts."
  ]);
});

test("id, title and objective name the task, the delegation message and the commitment", async () => {
  const { plan } = (await main()).good;
  const [task] = plan.tasks;
  assert.equal(task!.id, "task_notes_draft");
  assert.equal(task!.objective, "Draft the 2.4.0 release notes from the merged changes.");
  assert.equal(task!.to.id, "agent:writer");
  assert.equal(plan.delegationMessages[0]!.contentSummary, "Draft the notes");
  assert.equal(plan.commitments[0]!.statement, "Deliver Draft the notes with reviewable evidence.");
  assert.deepEqual(plan.commitments[1]!.dependencies, ["draft"]);
  assert.equal(plan.workItems[0]!.reviewer?.id, "agent:editor");
});
