import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./screen-before-put.ts";

test("put() refuses a secret by default; screening first refuses it as a value and redacts PII; writeGate: false stores it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { refused, raw, secret, contact, records } = await main();

  assert.equal(refused, "MEMORY_WRITE_BLOCKED");
  assert.equal(raw.content, "Token AKIAIOSFODNN7EXAMPLE.");
  assert.deepEqual(secret, { stored: false, blockedBy: ["secret.aws-access-key-id"] });
  assert.deepEqual(contact, { stored: true, content: "Her email is [REDACTED:pii.email]." });
  assert.equal(records.length, 1);
  assert.equal((records[0]!.metadata?.memoryGuard as { verdict: string }).verdict, "flagged");
  assert.equal(log.mock.calls.length, 4);
});
