// Branch edges are not exclusive: an urgent billing ticket takes both branches. The fallback runs
// only when no branch matched, and a node no edge reached does not run at all.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./branching.ts";

test("every matching branch runs, and the fallback only when none did", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const [billing, urgentBilling, howTo] = await main();

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "T-1 -> billing",
    "T-2 -> oncall + billing",
    "T-3 -> general"
  ]);
  assert.deepEqual(billing!.output, { oncall: null, billing: "billing", general: null });
  assert.deepEqual(urgentBilling!.output, { oncall: "oncall", billing: "billing", general: null });
  assert.deepEqual(howTo!.output, { oncall: null, billing: null, general: "general" });
  // Both branches of T-2 ran in the same superstep; the join waited for both.
  const supersteps = Object.fromEntries(urgentBilling!.steps.map((step) => [step.nodeId, step.superstep]));
  assert.deepEqual(supersteps, { input: 0, route: 1, oncall: 2, billing: 2, final: 3 });
});
