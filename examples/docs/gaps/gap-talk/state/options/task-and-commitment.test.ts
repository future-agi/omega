// CreateAgentTaskInput and CreateAgentCommitmentInput: given ids and times win, lists are copied,
// and nothing is validated or enforced by the constructors.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./task-and-commitment.ts";

test("task and commitment fields are recorded as given", async () => {
  const { parent, child, commitment, late } = await main();
  assert.match(parent.id, /^task_/, "an id is minted when none is given");
  assert.equal(parent.createdAt, parent.updatedAt, "updatedAt defaults to createdAt");
  assert.equal(child.id, "task-2.4-notes");
  assert.equal(child.parentTaskId, parent.id);
  assert.equal(child.updatedAt, "2026-09-27T09:00:00.000Z", "a given createdAt is also the updatedAt");
  assert.deepEqual(child.allowedTools, ["read_file", "write_file"]);
  assert.deepEqual(child.sandbox, { mode: "local", network: "none", root: "./notes" });
  assert.deepEqual(child.approvalRequirements, ["write_file outside ./notes"]);
  assert.equal(commitment.to, undefined, "a commitment may have no recipient");
  assert.deepEqual(commitment.dependencies, [parent.id]);
  assert.equal(commitment.confidence, 0.8);
  assert.deepEqual(late.budget, { maxModelCalls: -5 }, "the constructor does not check the budget");
  assert.equal(late.deadline, "2020-01-01T00:00:00.000Z", "nor the deadline");
});
