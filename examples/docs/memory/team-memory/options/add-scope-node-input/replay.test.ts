// Replayed nodes keep their createdAt and version; a new node takes the tree clock and the next
// version; metadata is stored on the node; a duplicate, an orphan and an inverted path are refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./replay.ts";

test("AddScopeNodeInput: path, metadata, createdAt and version", async () => {
  const result = await main();
  assert.deepEqual(result.replayed, [
    "org:acme v1 2026-01-05T08:00:00.000Z",
    "org:acme/team:ops v2 2026-01-05T08:00:00.000Z",
    "org:acme/team:ops/agent:bot v3 2026-09-01T09:00:00.000Z"
  ]);
  assert.deepEqual(result.metadata, { region: "eu" });
  assert.deepEqual(result.added, { version: 3, createdAt: "2026-09-01T09:00:00.000Z" });
  assert.equal(result.treeVersion, 3);
  assert.deepEqual(result.refused, ["MMS_NODE_EXISTS", "MMS_PARENT_NOT_FOUND", "MMS_INVALID_HIERARCHY"]);
});
