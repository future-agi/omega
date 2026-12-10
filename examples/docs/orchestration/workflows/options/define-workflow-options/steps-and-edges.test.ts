// Chaining adds `input` and `final` and links the steps in order; `final` reads the last step's
// output. Explicit edges are kept as given, and nothing is chained.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./steps-and-edges.ts";

test("without edges the steps are chained; with edges the graph is as given", async () => {
  const { chained, explicit, empty } = await main();
  assert.deepEqual(chained.nodes.map((node) => [node.id, node.kind]), [
    ["input", "input"],
    ["classify", "decision"],
    ["respond", "decision"],
    ["final", "output"]
  ]);
  assert.deepEqual(chained.edges.map((edge) => edge.id), ["input-classify", "classify-respond", "respond-final"]);
  assert.deepEqual(chained.nodes.at(-1)!.config, { inputFrom: "nodes.respond" });
  assert.deepEqual(chained.entryNodeIds, ["input"]);
  assert.equal(chained.outputNodeId, "final");

  assert.deepEqual(explicit.edges.map((edge) => edge.id), [
    "input-classify",
    "input-respond",
    "classify-final",
    "respond-final"
  ]);
  assert.equal(empty, "defineWorkflow requires at least one step.");
});
