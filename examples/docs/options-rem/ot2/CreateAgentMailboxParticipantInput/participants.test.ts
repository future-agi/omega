// An endpoint is stored as a reference (id, kind, agentId, name); the first entry for an id wins and
// later ones are dropped; participants are sorted by id; required, capabilities and metadata are kept.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./participants.ts";

test("how participants are stored", async () => {
  const result = await main();
  assert.deepEqual(result.participants, [
    { endpoint: { id: "agent:lead", kind: "human" }, role: "main" },
    {
      endpoint: { id: "agent:worker", kind: "agent", name: "Upload fixer" },
      role: "worker",
      required: true,
      capabilities: ["typescript", "git"],
      metadata: { pool: "ci" }
    }
  ]);
  assert.equal(result.withWorkers, 1);
  assert.equal(result.withReviewers, 0, "the second entry for agent:worker was dropped");
});
