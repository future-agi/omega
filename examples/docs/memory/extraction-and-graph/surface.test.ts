import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./surface.ts";

test("noun phrases and surface kinds are found; the clause window respects sentences and bystanders", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "The billing service depends on the payment gateway for every settlement run.",
    "  entities: noun_phrase:billing service, noun_phrase:payment gateway, noun_phrase:settlement run",
    "  relations: billing service --requires--> payment gateway",
    "See https://acme.test/runbook and packages/core/src/retry.ts for `retry_budget`.",
    "  entities: proper:See, url:https://acme.test/runbook, path:packages/core/src/retry.ts, quoted:retry_budget",
    "  relations: none",
    "The audit committee approved the budget.",
    "  entities: noun_phrase:audit committee",
    "  relations: none",
    "Vega Cluster uses Atlas Queue now.",
    "  entities: proper:Vega Cluster, proper:Atlas Queue",
    "  relations: vega cluster --uses--> atlas queue",
    "Vega Cluster stopped. It uses Atlas Queue now.",
    "  entities: proper:Vega Cluster, proper:Atlas Queue",
    "  relations: none",
    "Acme Holdings owns the Riverton Warehouse and leases it to Northbay Freight.",
    "  entities: proper:Acme Holdings, proper:Riverton Warehouse, proper:Northbay Freight",
    "  relations: acme holdings --owns--> riverton warehouse"
  ]);
});
