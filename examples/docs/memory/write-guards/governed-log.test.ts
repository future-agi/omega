import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./governed-log.ts";

test("the governed runtime's log redacts PII and refuses a secret with MEV_WRITE_GUARD_BLOCKED", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const kept = await main();

  assert.equal(kept.content?.text, "Alice's email is [REDACTED:pii.email].");
  const guard = kept.metadata?.memoryGuard as { verdict: string; redacted: boolean };
  assert.equal(guard.verdict, "flagged");
  assert.equal(guard.redacted, true);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "stored: Alice's email is [REDACTED:pii.email].",
    'refused: MEV_WRITE_GUARD_BLOCKED, blocked by ["secret.aws-access-key-id"]',
    "events in the log: 1"
  ]);
});
