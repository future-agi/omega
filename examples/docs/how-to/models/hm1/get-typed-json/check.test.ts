// Pins what the "Check that it works" command prints, line for line.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VALID, main } from "./check.ts";

test("the check prints the repair turn, then the typed ticket from the repaired reply", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { ticket, requests } = await main();
  assert.deepEqual(ticket, VALID);
  assert.equal(requests.length, 2);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["repair turns: 1"],
    ["billing, priority 2: Charged twice for order A-1042."]
  ]);
});
