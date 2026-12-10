// Secret redaction, keyless: the real rendering rules over a config object.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, CONFIG } from "./redaction.ts";

test("secret fields render as placeholders or fingerprints, references and containers stay readable", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { placeholder, fingerprinted } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'provider: "openai"',
    'apiKey: "[redacted]"',
    'webhook: {"url":"https://hooks.example.com/ci","signingSecret":"[redacted]"}',
    'credentialRefs: ["vault://ci/openai"]',
    'securitySchemes: {"apiKey":{"type":"apiKey","name":"X-Api-Key","in":"header"}}',
    'pushToken: "[redacted]"',
    'tenantPin: "4411"',
    "fingerprint mode, apiKey: [redacted:sha256:bbf2253394a5]",
    "fingerprint mode, tenantPin: [redacted:sha256:8ed5f6c97c68]",
    "same value, same fingerprint: true"
  ]);
  assert.equal(CONFIG.apiKey, "docs-example-api-key", "the input is not modified");
  assert.deepEqual(placeholder.securitySchemes, CONFIG.securitySchemes);
  assert.ok(!JSON.stringify(fingerprinted).includes("docs-example"));
});
