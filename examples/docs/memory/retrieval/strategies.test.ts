// Each sample query selects the law named for it, and the five laws carry the weights the page lists.
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyMemoryQueryShape } from "@omega/memory";
import { main } from "./strategies.ts";

test("the classifier picks one law per query shape, and each law is a weight set", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const laws = await main();
  const picked = log.mock.calls.slice(0, 5).map((call) => String(call.arguments[0]).split(" ")[0]);
  assert.deepEqual(picked, ["focused", "entity", "relational", "temporal", "aggregate"]);
  assert.deepEqual(laws.map((plan) => plan.strategy), ["focused", "entity", "relational", "temporal", "aggregate"]);
  assert.deepEqual(laws[0]!.policy, {});
  assert.deepEqual(laws[1]!.policy, { entityWeight: 4.5, tagWeight: 2, keywordWeight: 1.2, recencyWeight: 0.25 });
  assert.equal(laws[2]!.graphDepth, 3);
  assert.equal(laws[2]!.graphWeight, 7);
  assert.equal(laws[4]!.coverage?.weight, 0.35);
  assert.equal(classifyMemoryQueryShape("invoice policy").margin, 1);
});
