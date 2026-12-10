import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryGraphIndex, type MemoryGraphExtractor } from "@omega/memory";
import { main, ticketExtractor } from "./extractor.ts";

test("the custom extractor names the index and trades reach for precision", async () => {
  assert.deepEqual(await main(), {
    deterministic: { by: "omega-deterministic-graph-extractor/v0", reached: ["t1", "t2", "t3"] },
    custom: { by: "acme-tickets-v1", reached: ["t1", "t2"] }
  });
  assert.equal(ticketExtractor.id, "acme-tickets-v1");
});

test("an extractor without an id or extract function is refused", () => {
  const broken = { id: "x" } as unknown as MemoryGraphExtractor;
  assert.throws(() => createMemoryGraphIndex({ extractor: broken }), { code: "MEMGRAPH_INVALID_EXTRACTOR" });
});
