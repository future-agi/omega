import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./receipt.ts";

test("review status and evidence decide held, ready or blocked", async () => {
  assert.deepEqual(await main(), {
    pending: "held",
    approved: "ready",
    rejected: "blocked",
    evalRequired: "held",
    evalGiven: "ready",
    recorded: { cycleId: "nightly-2026-09-25", actorId: "rest-cycle", decision: "apply" }
  });
});
