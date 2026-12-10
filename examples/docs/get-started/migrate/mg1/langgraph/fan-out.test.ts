// Both lookups share one superstep; the join waits for both and gets their outputs in edge order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./fan-out.ts";

test("two branches in one superstep, then the join", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const run = await main();
  assert.equal(run.status, "succeeded");
  const byStep = Object.fromEntries(run.steps.map((step) => [step.nodeId, step.superstep]));
  assert.equal(byStep.weather, byStep.events);
  assert.equal(byStep.plan, byStep.weather! + 1);
  assert.equal(run.output, "Lisbon: sunny, 24 degrees | Lisbon: fado at 21:00");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["[input] [weather, events] [plan] [final]"],
    ["Lisbon: sunny, 24 degrees | Lisbon: fado at 21:00"]
  ]);
});
