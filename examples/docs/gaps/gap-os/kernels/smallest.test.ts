// The smallest process-kernel example, keyless: the real kernel, its budget check and its
// lifecycle table.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smallest.ts";

export const EXPECTED = [
  "status: killed (budget), tokens 12000",
  "events: spawned -> started -> heartbeat -> spend_recorded -> spend_recorded -> pressure -> killed",
  "start again: illegal_transition"
];

test("the second charge crosses the token budget and the kill is final", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const record = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(record.status, "killed");
  assert.equal(record.spend.tokens, 12_000);
  assert.ok(record.endReason?.startsWith("Killed on budget breach: tokens 12000 > 10000"));
});
