// Every record field reaches the store as given, and the step adds an omegaDurableTask block beside
// the caller's metadata. A record the store refuses (a user-scoped record with no ownerId) rejects the
// whole epoch and leaves the step started in the journal.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./record.ts";

test("what the record fields become, and what the store refuses", async () => {
  const result = await main();
  assert.equal(result.shared, "succeeded");
  assert.deepEqual(result.stored, {
    scope: "workspace",
    workspaceId: "ws-docs",
    orgId: "acme",
    ownerId: "user-7",
    sessionId: "standup-0925",
    kind: "semantic",
    tags: ["release"],
    importance: 0.8,
    metadataKeys: ["topic", "omegaDurableTask"]
  });
  assert.equal(
    result.noOwner,
    "Refusing to store a memory record the read path would reject (a user-scoped record must carry ownerId). A record accepted on write and dropped on load is silent data loss."
  );
  assert.deepEqual(result.journal, ["mon succeeded", "tue started"]);
});
