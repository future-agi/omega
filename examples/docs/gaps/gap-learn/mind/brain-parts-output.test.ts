// Pins the three output blocks the persistent-mind page shows under brain.ts's three code blocks:
// each part, run on its own, prints the same lines as in the whole run.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { main as output } from "./output.ts";

async function printed(t: TestContext, which: "brain-durable" | "brain-layered" | "brain-lifecycle"): Promise<string[]> {
  const log = t.mock.method(console, "log", () => {});
  await output(which);
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  log.mock.restore();
  return lines;
}

test("brain-durable", async (t) => {
  assert.deepEqual(await printed(t, "brain-durable"), [
    "after reopen: 2 memories, 5 recorded uses",
    "top hit: Refunds over 500 dollars need a manager. (terms: baseLevel, spreading, partialMatch, importance, strength)"
  ]);
});

test("brain-layered", async (t) => {
  assert.deepEqual(await printed(t, "brain-layered"), [
    "promote account note: false (names an account number)",
    "promote reset tip: true",
    'support-bot reads: private "Account 4417", private "Reset links", society "Reset links"',
    'billing-bot reads: private "Account 4417", private "Reset links"',
    'after rollback: private "Account 4417", private "Reset links"'
  ]);
});

test("brain-lifecycle", async (t) => {
  assert.deepEqual(await printed(t, "brain-lifecycle"), [
    "recall reinforced 1; consolidation wrote 1 summary, retired 3 episodes",
    'tiers now: {"working":0,"episodic":0,"semantic":1}',
    'after rollback: {"working":0,"episodic":3,"semantic":0}'
  ]);
});
