// runId, idGen and the clocks pin a tree's identity; getWorkBlockReason stops it with its reason; an
// aborted signal rejects; the mesh carries a member's result to a member of the other team whose lane
// has not started, that lane reads it, and restrict blocks those sends.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./control.ts";

test("identity, stopping and the mesh", async () => {
  const result = await main();
  assert.deepEqual(result.pinned, {
    runId: "db-run-7", teams: ["team-1", "team-2"], firstEventAt: "2026-09-25T09:00:00.000Z"
  });
  assert.equal(result.blocked, "terminated: nightly budget spent");
  assert.equal(result.aborted, "AbortError");
  assert.deepEqual(result.mesh, { delivered: 2, blocked: 0, crossNode: 2, read: 2, unread: 0 });
  assert.deepEqual(result.meshRestricted, { delivered: 0, blocked: 2, crossNode: 0, read: 0, unread: 0 });
});
