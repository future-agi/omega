// off and inspect send without checking; enforce refuses before sending; requireAuthentication
// refuses a card that asks for nothing; a card with an empty requirement allows anonymous calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./auth-policy.ts";
import { main as output } from "./auth-policy-output.ts";

test("each auth policy", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { secured, open } = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "off, no token        A2A message/send failed with HTTP 401.",
    "inspect, no token    A2A message/send failed with HTTP 401.",
    "inspect, token       sent; report ok: true",
    "enforce, no token    refused before sending: declared_auth_not_satisfied",
    "open card, required  refused before sending: authentication_required",
    "bearer or none: requires false, anonymous true"
  ]);
  assert.equal(secured.rpc().length, 3, "off, inspect and inspect-with-token reached the peer; enforce did not");
  assert.equal(open.rpc().length, 0);
  assert.equal(typeof main, "function");
});
