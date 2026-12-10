import { describe, expect, it } from "vitest";
import { MEMORY_GRAPH_UNGATED, MemoryGraphError, createMemoryGraphIndex } from "./graph/index.js";
import type { MemoryGraphExpandOptions } from "./graph/index.js";

/**
 * `MemoryGraphIndex.expand` reads nothing without a visibility gate: a call that passes none is refused,
 * and the ungated walk is the explicit `MEMORY_GRAPH_UNGATED`.
 */
async function indexed() {
  const index = createMemoryGraphIndex();
  await index.ingest([
    { id: "m1", text: "Vega Cluster runs the nightly job." },
    { id: "m2", text: "The nightly job writes to the Ledger Service." }
  ]);
  return index;
}

describe("graph expansion needs a visibility gate", () => {
  it("refuses an expansion with no visibility", async () => {
    const index = await indexed();
    for (const options of [undefined, {}, { depth: 1 }, { visibility: {} }] as unknown as MemoryGraphExpandOptions[]) {
      const refused = await index.expand("Vega Cluster", options).then(() => undefined, (error: unknown) => error);
      expect(refused).toBeInstanceOf(MemoryGraphError);
      expect(refused).toMatchObject({
        code: "MEMGRAPH_INVALID_CONFIG",
        message: "expand needs options.visibility: the gate over the memories this reader may see, or MEMORY_GRAPH_UNGATED to walk every memory."
      });
    }
  });

  it("walks every memory with MEMORY_GRAPH_UNGATED, and none with a gate that admits none", async () => {
    const index = await indexed();
    const ungated = await index.expand("Vega Cluster", { visibility: MEMORY_GRAPH_UNGATED });
    expect(ungated.events.map((event) => event.eventId)).toStrictEqual(["m1", "m2"]);
    expect(MEMORY_GRAPH_UNGATED.isVisible("anything")).toBe(true);
    expect(Object.isFrozen(MEMORY_GRAPH_UNGATED)).toBe(true);

    const gated = await index.expand("Vega Cluster", { visibility: { isVisible: () => false } });
    expect(gated.events).toStrictEqual([]);
  });
});
