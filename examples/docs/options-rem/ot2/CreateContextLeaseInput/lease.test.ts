// createContextLease validates nothing and fills id and createdAt; issuer and holder are stored as
// references; the review reads permissions, expiresAt and revokedAt; scope and metadata travel as given.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./lease.ts";

test("a lease's terms, and what a review makes of them", async () => {
  const result = await main();
  assert.deepEqual(result.stored, {
    issuer: { id: "researcher", kind: "agent", agentId: "researcher" },
    holder: { id: "analyst", agentId: "analyst" },
    scope: "pricing-review",
    metadata: { workItemId: "compare-pricing" }
  });
  assert.deepEqual(result.reviews, {
    "read at 10:00": "passed",
    "write_back at 10:00": "failed (permissions)",
    "read at 19:00": "failed (active)",
    "revoked, read at 10:00": "failed (active)"
  });
  assert.deepEqual(result.unchecked, { id: true, permissions: [] });
});
