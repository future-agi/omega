import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryGraphIndex, MEMORY_GRAPH_UNGATED, type MemoryGraphExpandOptions } from "@omega/memory";
import { main } from "./expand.ts";

test("depth, hopDecay and maxEvents shape the walk; specificity stands down on a common entity", async () => {
  assert.deepEqual(await main(), {
    depth0: ["m1:1"],
    depth1: ["m1:1", "m2:0.5"],
    hopDecay: ["m1:1", "m2:0.25", "m3:0.053125"],
    maxEvents: ["m1:1", "m2:0.5"],
    acme: { events: 0, withheld: ["ent:proper:acme corp"] },
    acmeUnfiltered: 5,
    acmeRaised: 5
  });
});

test("an invalid depth or hopDecay is refused, and so is an expansion with no visibility", async () => {
  const index = createMemoryGraphIndex();
  const every = { visibility: MEMORY_GRAPH_UNGATED };
  await assert.rejects(index.expand("x", { ...every, depth: -1 }), { code: "MEMGRAPH_INVALID_CONFIG" });
  await assert.rejects(index.expand("x", { ...every, hopDecay: 0 }), { code: "MEMGRAPH_INVALID_CONFIG" });
  await assert.rejects(index.expand("x", { ...every, specificity: { maxShare: 0 } }), { code: "MEMGRAPH_INVALID_CONFIG" });
  await assert.rejects(index.expand("x", {} as MemoryGraphExpandOptions), {
    code: "MEMGRAPH_INVALID_CONFIG",
    message: "expand needs options.visibility: the gate over the memories this reader may see, or MEMORY_GRAPH_UNGATED to walk every memory."
  });
});
