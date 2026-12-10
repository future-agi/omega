// The inherited team grant reaches the agent node; the stored producer id is the checked principal,
// whatever producer id the caller passed; the caller's source is kept; a revoke denies the next read.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./gate.ts";

test("the gate enforces grants on the agent's own reads and writes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { event, pack, authority } = await main();
  assert.equal(authority, "gate-local");
  assert.equal(event.producer.id, "bot");
  assert.equal(event.producer.name, "Ops bot");
  assert.equal(event.producer.source, "tool");
  assert.equal(pack.tokenBudget, 2048, "the default token budget");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "written by bot (tool)",
    "recalled: Restart the queue worker with the drain flag.",
    "after revoke: MMS_ACCESS_DENIED Read denied: no read grant for bot."
  ]);
});
