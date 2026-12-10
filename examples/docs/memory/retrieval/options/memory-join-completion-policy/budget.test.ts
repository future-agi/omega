// Each budget field changes the splice: fewer completions per anchor, fewer anchors, a shallower
// pool, or none at all. An invalid budget takes the default rather than 0.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./budget.ts";

test("MemoryJoinCompletionPolicy bounds anchors, completions and pool depth", (t) => {
  t.mock.method(console, "log", () => {});
  const orders = main();
  const unchanged = "owner dashboards restarts engineer oncall";
  assert.equal(orders["defaults"], "owner engineer(+engineer for owner) oncall(+oncall for owner) dashboards restarts");
  assert.equal(orders["completions 1"], "owner engineer(+engineer for owner) dashboards oncall(+oncall for dashboards) restarts");
  assert.equal(orders["anchors 1, completions 1"], "owner engineer(+engineer for owner) dashboards restarts oncall");
  assert.equal(orders["poolSize 3"], unchanged);
  assert.equal(orders["anchors 0"], unchanged);
  assert.equal(orders["completions -1"], orders["defaults"]);
});
