import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./include-promoted.ts";

test("promoted events past retention are exempt unless includePromoted is true", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { kept, swept } = await main();

  assert.deepEqual(kept.tombstoned, ["chat-note"]);
  assert.deepEqual(kept.exempt, ["refund-policy"]);
  assert.deepEqual(swept.tombstoned, ["refund-policy", "chat-note"]);
  assert.deepEqual(swept.exempt, []);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "default: tombstoned [chat-note], exempt [refund-policy]",
    "includePromoted: tombstoned [refund-policy, chat-note], exempt []"
  ]);
});
