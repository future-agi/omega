// The "Approvals" reference page (deploy/approvals.md), "Who may decide": an approval step that names `approvers` refuses
// the deployment token's decision with 403 approval_not_allowed (refusal APPROVAL_NOT_ALLOWED), the approval stays
// pending, and the record lists the approvers. Keyless.
import assert from "node:assert/strict";
import { test } from "node:test";
import { APPROVERS, main } from "./approvers.ts";

type Json = Record<string, unknown>;

test("a step's approvers refuse a caller who is not listed", { timeout: 90_000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const ran = await main();
  assert.equal(ran.approval.status, "pending", ran.serveLog);
  assert.deepEqual((ran.approval.whoMayDecide as Json).approvers, APPROVERS);
  assert.equal(ran.refused.status, 403, JSON.stringify(ran.refused.body));
  const error = ran.refused.body.error as Json;
  assert.equal(error.code, "approval_not_allowed");
  const refusal = (error.details as { refusal: Json }).refusal;
  assert.equal(refusal.code, "APPROVAL_NOT_ALLOWED");
  assert.equal(refusal.kind, "policy");
  assert.equal(typeof refusal.cause, "string");
  assert.equal(typeof refusal.next, "string");
  assert.equal(ran.stillPending, true);
});
