import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./score-event.ts";

test("the event-log law weights by evidence class, halves per tier half-life, and boosts validated use", async (t) => {
  t.mock.method(console, "log", () => {});
  const rows = await main();
  assert.equal(rows["observe"].evidenceClass, "observed");
  assert.equal(rows["claim"].evidenceClass, "unverified");
  assert.equal(rows["claim with a receipt"].evidenceClass, "executed");
  assert.equal(rows["claim, durable"].evidenceClass, "durable");
  assert.equal(rows["claim"].recencyFactor, 0.5, "unverified memory halves in 7 days");
  assert.ok(rows["claim, durable"].recencyFactor > 0.9, "durable memory halves in 90 days");
  assert.ok(rows["claim, 3 validated uses"].score > rows["claim"].score);
  assert.equal(rows["claim, 3 validated uses"].ageMs, 24 * 60 * 60 * 1000, "a validated use restarts the age clock");
  assert.equal(rows["claim, 3 validated uses"].accessBoost, 0.25 * 2);
});
