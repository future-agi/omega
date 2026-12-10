import assert from "node:assert/strict";
import { test } from "node:test";
import { newLog, observe, promote } from "./event-log-helpers.ts";

test("promote makes an event durable through a passing receipt", () => {
  const log = newLog();
  const event = observe(log, "fact", "workspace", "2026-01-01T00:00:00.000Z", "Refunds take 5 days");
  assert.equal(log.effectiveTier(event.id), "unverified");
  promote(log, event);
  assert.equal(log.effectiveTier(event.id), "durable");
  assert.equal(log.verifyChain().ok, true);
});
