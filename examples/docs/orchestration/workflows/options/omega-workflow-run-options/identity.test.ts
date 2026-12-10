// The tool step sees the run's identity. Without a sessionId, a tool step's session is the workflow
// run id. The run result carries the metadata back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./identity.ts";

test("sessionId, userId, workspaceId and metadata reach the steps", async () => {
  const { identified, anonymous } = await main();
  assert.deepEqual(identified.output, {
    sessionId: "support-chat-9",
    userId: "user-42",
    workspaceId: "acme",
    plan: "enterprise"
  });
  assert.deepEqual(identified.metadata, { plan: "enterprise" });
  const bare = anonymous.output as { sessionId: string; userId: null };
  assert.equal(bare.sessionId, anonymous.id);
  assert.equal(bare.userId, null);
  assert.equal(anonymous.metadata, undefined);
});
