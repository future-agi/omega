// Credential refs and bindings decide the headers; the default header name of a second
// `credential:` ref is not a valid HTTP header name, so that call fails before it is sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as output } from "./credentials-output.ts";
import { main } from "./credentials.ts";
import { startStandInRuntime } from "../../stand-in-runtime.ts";

test("bindings choose the headers; an optional credential that is missing does not block", async (t) => {
  t.mock.method(console, "log", () => {});
  const runtime = await startStandInRuntime();
  try {
    const { byRefs, byBindings, outcomes } = await main(runtime.url);
    assert.deepEqual(byRefs.requiredCredentialRefs, ["credential:fleet-token", "credential:tenant-id"]);
    assert.deepEqual(byBindings.requiredCredentialRefs, ["credential:billing-key", "credential:tenant-id"], "required: false is not listed");
    assert.equal(outcomes[0]!.status, "failed");
    assert.equal(outcomes[1]!.status, "accepted");
    const [sent] = runtime.invocations();
    assert.equal(sent!.body.adapterId, "by-bindings", "the failed call never reached the runtime");
    assert.equal(sent!.headers["x-billing-key"], "key-9", "api_key sends the value as is");
    assert.equal(sent!.headers.authorization, undefined, "the optional audit token was not resolved, so no header");
  } finally {
    await runtime.close();
  }
});

test("the output script prints the evidence and the headers", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "by-refs: failed; required credential:fleet-token, credential:tenant-id",
    "  credential:fleet-token=resolved (authorization); credential:tenant-id=resolved (x-omega-runtime-credential-credential:tenant-id)",
    "by-bindings: accepted; required credential:billing-key, credential:tenant-id",
    "  credential:billing-key=resolved (x-billing-key); credential:tenant-id=resolved (x-tenant); credential:audit-token=not_required (authorization)",
    "by-refs was not sent: its second header name is not a valid HTTP header name",
    "by-bindings sent: x-billing-key: key-9, x-tenant: acme"
  ]);
});
