// The supervisor's runner sets the preview size and, for a session with no limit of its own, the
// budget; the store is a file; a fixed id is unique per process, and only a supervisor with that id
// sweeps the sessions it left running.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./supervisor.ts";

test("runner, store and supervisorId", async () => {
  const result = await main();
  assert.equal(result.preview, "xxxxxxxxxxxx...");
  assert.equal(result.sessionBudget, 5000);
  assert.equal(result.leftBudget, 1000);
  assert.equal(result.duplicate, "Subagent supervisorId is already active in this process: review-desk");
  assert.equal(result.sweptByOther, 0);
  assert.deepEqual(result.sweptOnRestart, ["failed"]);
  assert.deepEqual(result.storedStatuses, ["succeeded", "failed"]);
});
