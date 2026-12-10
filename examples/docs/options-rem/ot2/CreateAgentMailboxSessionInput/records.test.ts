// A paused session still takes deliveries and each one moves updatedAt; an archived one refuses them;
// evidence refs are trimmed and de-duplicated; the links are what the session filter matches.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./records.ts";

test("status, links, evidence and metadata on a session", async () => {
  const result = await main();
  assert.equal(result.status, "paused");
  assert.deepEqual(result.updatedAt, {
    saved: "2026-09-25T09:00:00.000Z",
    afterDelivery: "2026-09-25T09:05:00.000Z"
  });
  assert.deepEqual(result.links, { conversationId: "conv-88", taskId: "release-2.4.0", traceId: "trace-41" });
  assert.deepEqual(result.evidenceRefs, ["pr:512"]);
  assert.deepEqual(result.metadata, { team: "docs" });
  assert.equal(result.refused, "agent_mailbox_session_archived");
  assert.deepEqual(result.byTask, ["Review the 2.4.0 release notes"]);
});
