// The event-log packer: the redacted memory is dropped without its content ever being read, the
// oldest memory does not fit the budget, and each packed item carries its citation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./pack-events.ts";

test("packContext packs by decay under a budget and reports every drop with its reason", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const pack = await main();
  assert.deepEqual(pack.items.map((item) => item.citation.eventId), ["mev_branch", "mev_undo"]);
  assert.deepEqual(pack.dropped, [
    { eventId: "mev_secret", reason: "redacted" },
    { eventId: "mev_ticket", reason: "budget" }
  ]);
  assert.equal(pack.tokensUsed <= pack.tokenBudget, true);
  assert.equal(JSON.stringify(pack).includes("hunter2"), false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "Deploys run from the release branch.",
    "Roll back a deploy with the undo command.",
    "[memory mev_branch | tier=unverified | by=ops-bot | at=2026-09-24T09:00:00.000Z | scope:ops,source:learning]\n" +
      "[memory mev_undo | tier=unverified | by=ops-bot | at=2026-09-10T09:00:00.000Z | scope:ops,source:learning]",
    "dropped mev_secret: redacted",
    "dropped mev_ticket: budget"
  ]);
});
