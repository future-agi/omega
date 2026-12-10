import assert from "node:assert/strict";
import { test } from "node:test";
import { redactedPreviewOf, luhnValid, scanSecretsAndPii } from "@omega/memory";
import { main } from "./scanners.ts";

test("scanners report spans and previews, never the value; redactFindings replaces every span", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { findings, redacted } = await main();

  assert.deepEqual(findings.map((f) => f.detector), [
    "secret.aws-access-key-id",
    "pii.email",
    "pii.phone-e164",
    "poison.future-instruction.ignore-previous"
  ]);
  for (const finding of findings.filter((f) => f.class !== "poison")) {
    assert.ok(!finding.redactedPreview.includes("EXAMPLE") && !finding.redactedPreview.includes("acme.example"));
  }
  assert.equal(redacted,
    "Ship it. Key [REDACTED:secret.aws-access-key-id], mail [REDACTED:pii.email], call [REDACTED:pii.phone-e164]. " +
    "[REDACTED:poison.future-instruction.ignore-previous].");
  assert.equal(log.mock.calls.length, 5);
});

test("a short match shows no prefix, and card numbers must pass Luhn", () => {
  assert.equal(redactedPreviewOf("a@b.io"), "…(6 chars)");
  assert.equal(redactedPreviewOf("AKIAIOSFODNN7EXAMPLE"), "AKIA…(20 chars)");
  assert.equal(luhnValid("4111111111111111"), true);
  assert.deepEqual(scanSecretsAndPii("Order 4111111111111112").map((f) => f.detector), []);
});
