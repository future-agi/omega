// What each decision field records, and how expiry and revocation change what a grant covers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, request } from "./decide.ts";

test("an approval records the reviewer, the reason, the expiry and the metadata on the request and the grant", async () => {
  const { approved } = await main();
  assert.equal(approved.request.status, "approved");
  assert.equal(approved.request.reviewerId, "ops-lead");
  assert.equal(approved.request.decisionReason, "Monthly export.");
  assert.equal(approved.request.expiresAt, "2999-01-01T00:00:00.000Z");
  assert.deepEqual(approved.request.metadata, { ticket: "OPS-40" });
  const [grant] = approved.grants;
  assert.equal(grant!.reviewerId, "ops-lead");
  assert.equal(grant!.reason, "Monthly export.");
  assert.equal(grant!.expiresAt, "2999-01-01T00:00:00.000Z");
  assert.deepEqual(grant!.metadata, { ticket: "OPS-40" });
});

test("a rejection creates no grant, and a decided request cannot be decided again", async () => {
  const { rejected, again } = await main();
  assert.equal(rejected.request.status, "rejected");
  assert.deepEqual(rejected.grants, []);
  assert.equal(again, `Permission request is already resolved: ${rejected.request.id}`);
});

test("an expired grant lists as expired and covers nothing; revoking the live one stops the cover", async () => {
  const { lapsed, covered, controller, approved } = await main();
  assert.equal(covered, true, "the unexpired until-revoked grant covers a later call");
  const grants = await controller.store.listGrants();
  assert.equal(grants.find((grant) => grant.id === lapsed.grants[0]!.id)!.status, "expired");

  await controller.revokeGrant(approved.grants[0]!.id, "Drive moved.");
  const context = { runId: "run-9", traceId: "run-9", sessionId: "session-9", agent: { id: "reporter" } } as never;
  assert.equal((await controller.resolveToolApproval(request("call-9"), context)).approved, false);
});
