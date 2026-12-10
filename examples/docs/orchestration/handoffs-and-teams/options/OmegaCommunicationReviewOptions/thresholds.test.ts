// Raising the bars turns the peer-routes, evidence-density and route-churn checks into warnings.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./thresholds.ts";

test("thresholds move checks from pass to warn", async () => {
  assert.deepEqual(await main(), {
    defaults: ["peer_routes: pass", "evidence_density: pass", "route_churn: pass", "problem_events: pass"],
    strict: ["peer_routes: warn", "evidence_density: warn", "route_churn: warn", "problem_events: pass"]
  });
});
