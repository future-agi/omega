// from and to are stored as references; intent, taskId and conversationId are what delivery filters
// match; priority does not reorder claims; the ref lists, confidentiality and metadata travel as given.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./routing.ts";

test("what the store reads from a message, and what it only carries", async () => {
  const result = await main();
  assert.deepEqual(result.from, { id: "agent:lead", kind: "agent", agentId: "lead" }, "transports is dropped");
  assert.equal(result.claimedFirst, "m1 (low)", "sequence order, not priority");
  assert.equal(result.claimedByIntent, "m2");
  assert.deepEqual(result.byTaskAndConversation, ["m1"]);
  assert.deepEqual(result.carried, {
    confidentiality: "internal",
    contextRefs: ["lease-7"],
    memoryRefs: ["mem_42"],
    artifactRefs: ["log:5120"],
    traceRefs: ["trace-41"],
    metadata: { channel: "ci" }
  });
});
