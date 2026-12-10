// Credential specs become bindings and secret refs; an optional credential that is missing makes the
// resolution review_required without blocking readiness; requireVersion blocks unversioned secrets.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./credential-specs.ts";

test("refs, header kinds, the optional credential and the lease policy", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { plain, resolved, readiness } = await main();
  assert.deepEqual(plain.manifest.requiredCredentialRefs, ["credential:engine-token", "credential:acme-billing"]);
  assert.deepEqual(resolved.optionalMissingCredentialRefs, ["credential:region"]);
  assert.deepEqual(readiness.missingCredentialRefs, []);
  assert.ok(!JSON.stringify(resolved.records).includes("\"t\""), "records hold evidence, not values");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "credential:engine-token -> bearer",
    "credential:acme-billing -> api_key",
    "credential:region -> header x-region",
    "required secrets: secret:workflow-runtime:ENGINE_TOKEN, secret:vault:acme/billing",
    "resolution: review_required, values for engine-token, billing",
    "readiness: ready",
    "with requireVersion: blocked"
  ]);
});
