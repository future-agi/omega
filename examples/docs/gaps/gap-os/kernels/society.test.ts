// The society scheduler, keyless: the real roster, assignment machine, commitments and ledger, with
// an injected clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./society.ts";

export const EXPECTED = [
  "bo leaves: reassigned, draft-post -> ana",
  "breached at 13:00: check-links @cy",
  "commitments: compare-prices @ana fulfilled, draft-post @bo released, check-links @cy breached, draft-post @ana open",
  "ledger: 15 events: spawn, admit, spawn, admit, spawn, admit, assign, assign, assign, start, message, complete, handoff, scale_down, dissent"
];

test("open work moves with a receipt, a missed due date is a breach, and the ledger keeps every step", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  const handoff = result.removal.reassigned?.[0];
  assert.equal(handoff?.from.id, "bo");
  assert.equal(handoff?.workItem, "draft-post");
  const message = result.ledger.find((event) => event.kind === "message");
  assert.equal(message?.summary, "Vendor B is 20% cheaper; use it in the post.");
  assert.deepEqual(result.ledger.map((event) => event.seq), result.ledger.map((_, index) => index));
});
