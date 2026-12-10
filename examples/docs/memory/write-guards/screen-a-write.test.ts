import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./screen-a-write.ts";

test("PII is redacted and flagged; a secret blocks the write", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { contact, secret } = await main();

  assert.equal(contact.verdict, "flagged");
  assert.equal(contact.blocked, false);
  assert.equal(contact.content.text, "Alice's email is [REDACTED:pii.email].");
  assert.equal(secret.blocked, true);
  assert.deepEqual(secret.blockedBy, ["secret.aws-access-key-id"]);
  assert.equal(JSON.stringify(secret).includes("AKIAIOSFODNN7EXAMPLE"), false, "no finding or copy holds the key");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "contact: verdict flagged, blocked false",
    "  pii.email (pii): alic…(17 chars)",
    "  safe copy: Alice's email is [REDACTED:pii.email].",
    "secret: verdict flagged, blocked true",
    "  secret.aws-access-key-id (secret): AKIA…(20 chars)",
    "  safe copy: Deploy with key [REDACTED:secret.aws-access-key-id]."
  ]);
});
