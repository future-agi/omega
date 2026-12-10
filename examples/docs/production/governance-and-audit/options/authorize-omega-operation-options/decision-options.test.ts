// `at` stamps the decision without changing its fingerprint; `authorizationId` replaces the id derived
// from the fingerprint; `metadata` is stored and changes the fingerprint.
import assert from "node:assert/strict";
import { test } from "node:test";
import { authorizeOmegaOperation } from "@omega/core";
import { main } from "./decision-options.ts";

test("at, authorizationId and metadata land on the decision and in the ledger", async () => {
  const { plain, stamped, entry } = await main();
  assert.equal(stamped.at, "2026-09-25T09:00:00.000Z");
  assert.ok(plain.at > "2026-09-25T00:00:00.000Z", "without at, the decision is stamped now");
  assert.equal(stamped.authorizationId, "change-7731");
  assert.match(plain.authorizationId, /^operation-authorization-[0-9a-f]{16}$/);
  assert.deepEqual(stamped.metadata, { ticket: "CHG-7731", approvedBy: "user:lee" });
  assert.notEqual(stamped.fingerprint, plain.fingerprint, "metadata is part of the fingerprint");
  assert.deepEqual(entry.authorization.metadata, stamped.metadata);
  assert.equal(entry.authorization.decision, "allow");
  assert.equal(entry.authorization.matchedRole, "operator");
});

test("the time is not part of the fingerprint: the same decision at two times matches", () => {
  const policy = { roles: [] };
  const principal = { id: "user:bo", roles: [] };
  const request = { action: "promote", resource: "release" };
  const first = authorizeOmegaOperation(principal, request, policy, { at: "2026-09-25T09:00:00.000Z" });
  const second = authorizeOmegaOperation(principal, request, policy, { at: "2026-09-26T09:00:00.000Z" });
  assert.equal(first.fingerprint, second.fingerprint);
  assert.equal(first.authorizationId, second.authorizationId);
  assert.equal(first.decision, "deny");
});
