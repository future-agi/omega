// The approval records when it expires; after that time the sweep resumes the stored run, and the
// step takes its onExpire decision, marked expired.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./expiry.ts";

test("an unanswered approval takes its onExpire decision once a sweep resumes it after expiresAt", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { started, record } = await main();

  assert.equal(started.status, "waiting");
  const waiting = (started.output as { waiting: Record<string, unknown> }).waiting;
  assert.equal(typeof waiting.expiresAt, "string");
  assert.ok(Date.parse(waiting.expiresAt as string) >= Date.parse(started.endedAt));

  assert.equal(record.status, "succeeded");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "waiting",
    'succeeded: {"approved":false,"expired":true,"reason":"No one signed off in time."}'
  ]);
});
