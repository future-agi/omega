// The upgrade pair for binding context repair policies to the org and user of their capture. before.ts
// promotes without `capture`: the saved policy has no binding, is quarantined, and shapes nothing, and the
// run's memory.recalled event names the command that promotes it again. after.ts passes `capture` and the
// policy shapes the next run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";

const MODEL = "openai:gpt-4o-mini";
const exchanges = () => ["01", "02"].map((id) => replyExchange(MODEL, { id, text: "Seat 14A." }));

test("before.ts: a policy promoted without capture is quarantined and shapes nothing", async () => {
  const { result } = await withReplay({ exchanges: exchanges() }, before);
  assert.equal(result.policy.binding, undefined);
  assert.equal(result.shaped.repairPolicy, undefined);
  assert.equal(result.shaped.version.refs.length, 1);
  const notices = result.notices as Array<Record<string, unknown>>;
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!["reason"], "unbound");
  assert.equal(notices[0]!["repromoteCommand"], `omega context repair-policy-promote ${result.policy.applicationId} --status promoted --policy-id ${result.policy.policyId}`);
});

test("after.ts: with capture the policy is bound and shapes the next run", async () => {
  const { result } = await withReplay({ exchanges: exchanges() }, after);
  assert.deepEqual(result.policy.binding?.orgId, null);
  assert.equal(result.shaped.repairPolicy?.policyRecordId, result.policy.id);
  assert.equal(result.shaped.version.refs.length, 2);
  assert.equal(result.notices, undefined);
});
