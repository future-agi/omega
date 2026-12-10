// Two processes drain one mailbox file at once. Every delivery is claimed once, by one of them, and
// acknowledged by the process that claimed it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./two-workers.ts";

test("two processes sharing a FileAgentMailboxStore never claim the same delivery", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { first, second, deliveries } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["handled: 12, by both: 0"],
    ["acknowledged: 12 of 12"]
  ]);
  const handled = [...first, ...second].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  assert.deepEqual(handled, Array.from({ length: 12 }, (_, index) => `image-${index + 1}`));
  assert.equal(deliveries.length, 12);
  for (const delivery of deliveries) {
    const content = String(delivery.message.content);
    const claimant = first.includes(content) ? "agent:worker-1" : "agent:worker-2";
    assert.equal(delivery.status, "acknowledged");
    assert.equal(delivery.attempts, 1, `${content} was claimed once`);
    assert.equal(delivery.claimedBy?.id, claimant);
    assert.equal(delivery.acknowledgement?.by.id, claimant);
  }
});
