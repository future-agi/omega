// planId is derived from the plan's content unless given, so createdAt and the recorded fields change
// it; the recorded fields are kept but not checked; a task whose metadata names a planId counts only
// for the plan with that id.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./identity.ts";

test("how a session plan is named, and what naming it binds", async () => {
  const result = await main();
  assert.match(result.derivedId, /^agent-society-session-[0-9a-f]{16}$/);
  assert.equal(result.sameInputSameId, true);
  assert.equal(result.laterCreatedAt, true);
  assert.equal(result.recordedFieldsChangeTheId, true);
  assert.deepEqual(result.recorded, {
    initiator: { id: "agent:lead" },
    expected: ["release-notes:2.4.0"],
    sources: ["formed"],
    metadata: { release: "2.4.0" }
  });
  assert.equal(result.expectedButAbsent, "ready", "expected evidence is recorded, not required");
  assert.equal(result.derivedPlan, "ready", "the failed task names another plan");
  assert.equal(result.namedPlan, "task_failed");
  assert.equal(result.named, "board-2.4.0");
});
