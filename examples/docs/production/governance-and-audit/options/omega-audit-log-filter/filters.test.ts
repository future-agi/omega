// Each filter field narrows list() to exact matches; fields combine with AND; results are newest
// first; limit caps them after filtering.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryOmegaAuditLogStore, authorizeOmegaOperation } from "@omega/core";
import { main } from "./filters.ts";

test("each filter returns exactly the matching entries, newest first", async () => {
  const result = await main();
  assert.deepEqual(result.denied, [
    "agent:support deny send network post_webhook",
    "agent:support deny send network post_webhook"
  ]);
  assert.deepEqual(result.oneAgent, [
    "agent:oncall allow send network post_webhook",
    "agent:oncall allow read document read_ticket"
  ]);
  assert.deepEqual(result.network, [
    "agent:support deny send network post_webhook",
    "agent:oncall allow send network post_webhook",
    "agent:support deny send network post_webhook"
  ]);
  assert.deepEqual(result.oneTool, [
    "agent:oncall allow read document read_ticket",
    "agent:support allow read document read_ticket"
  ]);
  assert.deepEqual(result.newest, ["agent:support deny send network post_webhook"]);
});

test("limit 0 returns nothing; a negative limit is ignored; no filter returns everything", async () => {
  const ledger = new InMemoryOmegaAuditLogStore();
  const policy = { roles: [{ role: "reader", grants: [{ resource: "ticket", actions: ["read"] }] }] };
  for (const id of ["T-1", "T-2", "T-3"]) {
    await ledger.record(authorizeOmegaOperation({ id: "user:ana", roles: ["reader"] }, { action: "read", resource: "ticket", resourceId: id }, policy));
  }
  assert.equal((await ledger.list({ limit: 0 })).length, 0);
  assert.equal((await ledger.list({ limit: -1 })).length, 3);
  assert.equal((await ledger.list()).length, 3);
  assert.equal((await ledger.list({ principalId: "user:bo" })).length, 0, "no partial or prefix matching");
  assert.equal((await ledger.list({ principalId: "user" })).length, 0);
});
