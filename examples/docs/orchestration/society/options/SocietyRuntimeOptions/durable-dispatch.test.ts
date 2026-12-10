// Every subtask is enqueued, leased by the configured worker id and completed; the queue drains, the
// log is on disk, and recordMessages: false keeps peer messages off the society ledger. The quiet run
// sets no queueFilePath, so its queue is a file of its own under .omega/societies/sqlite-desk-2/.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./durable-dispatch.ts";

test("durable dispatch through a work queue", async (t) => {
  const result = await main();
  t.after(() => rmSync(result.dir, { recursive: true, force: true }));
  assert.equal(result.receipt.submitted, 2);
  assert.equal(result.receipt.leased, 2);
  assert.equal(result.receipt.completed, 2);
  assert.equal(result.receipt.drained, true);
  assert.equal(result.receipt.messagesRecorded, 2);
  assert.deepEqual(result.queueEvents.filter((type) => type !== "lease_renewed"),
    ["enqueued", "leased", "completed", "enqueued", "leased", "completed"]);
  assert.equal(result.leasedBy, "night-shift");
  assert.equal(result.priority, "high");
  assert.equal(result.quietMessagesRecorded, 0);
  assert.equal(result.quietQueueDir, join(".omega", "societies", "sqlite-desk-2"));
});
