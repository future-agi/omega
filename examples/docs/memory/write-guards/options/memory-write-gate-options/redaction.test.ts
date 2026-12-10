import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./redaction.ts";

test("redactPii and redactSecrets decide which spans the safe copy replaces", async (t) => {
  t.mock.method(console, "log", () => {});
  const copies = (await main()) as Record<string, { text: string; data: { contact: { email: string } } }>;

  assert.equal(copies["defaults"]!.text, "Card [REDACTED:pii.credit-card], token [REDACTED:secret.slack-token]");
  assert.equal(copies["defaults"]!.data.contact.email, "[REDACTED:pii.email]");
  assert.equal(copies["redactPii: false"]!.text, "Card 4111 1111 1111 1111, token [REDACTED:secret.slack-token]");
  assert.equal(copies["redactPii: false"]!.data.contact.email, "alice@example.com");
  assert.equal(copies["redactSecrets: false"]!.text, "Card [REDACTED:pii.credit-card], token xoxb-EXAMPLE-EXAMPLE-EXAMPLE");
});
