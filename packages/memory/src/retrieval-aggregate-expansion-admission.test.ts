import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import * as storeModule from "./stores/memory.js";
import type { MemoryQuery } from "./types.js";

const QUESTION = "How many different galleries did I visit across my trips?";
async function seeded(count: number): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore({ selector: null } as never);
  for (let index = 0; index < count; index += 1) {
    await store.put({ scope: "workspace", workspaceId: "w", content: `One of the galleries I went to was gallery number ${index}.`, tags: [], importance: 0.5 } as never);
  }
  return store;
}
const ask = (limit: number): MemoryQuery => ({ scopes: ["workspace"], workspaceId: "w", text: QUESTION, limit, retrieval: { aggregateExpansion: true } } as never);
const built = (): number => (storeModule as unknown as { memoryAdmissionIdsBuilt?: () => number }).memoryAdmissionIdsBuilt?.() ?? Number.NaN;

describe("aggregateExpansion admission ids", () => {
  it("both passes read the query's admission ids once, however many records the store holds", async () => {
    const counts: number[] = [];
    for (const size of [8, 60]) {
      const store = await seeded(size);
      const before = built();
      await store.search(ask(5));
      counts.push(built() - before);
    }
    expect(Number.isFinite(counts[0])).toBe(true);
    expect(counts[1]).toBe(counts[0]);
    // A handful of views per search (the outer pass, each expansion pass, the store's own filters), not one per record.
    expect(counts[0]).toBeLessThanOrEqual(8);
  });
});
