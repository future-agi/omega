import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryQuery } from "./types.js";

const fused: Array<{ first: number; second: number; limit: number }> = [];
vi.mock("./rank/aggregate-expansion.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./rank/aggregate-expansion.js")>();
  return {
    ...original,
    fuseAggregateExpansion: (first: readonly unknown[], second: readonly unknown[], limit: number, query: string) => {
      fused.push({ first: first.length, second: second.length, limit });
      return (original.fuseAggregateExpansion as (...args: unknown[]) => unknown)(first, second, limit, query);
    }
  };
});

const QUESTION = "How many different galleries did I visit across my trips?";
async function seeded(count: number): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore({ selector: null } as never);
  for (let index = 0; index < count; index += 1) {
    await store.put({ scope: "workspace", workspaceId: "w", content: `One of the galleries I went to was gallery number ${index}.`, tags: [], importance: 0.5 } as never);
  }
  return store;
}
const ask = (limit: number): MemoryQuery => ({ scopes: ["workspace"], workspaceId: "w", text: QUESTION, limit, retrieval: { aggregateExpansion: true } } as never);

describe("aggregateExpansion store window", () => {
  it("the store reads at most 200 candidates per pass for a limit of 60, and the limit itself above 200", async () => {
    const store = await seeded(300);
    fused.length = 0;
    await store.search(ask(60));
    expect(fused).toEqual([{ first: 200, second: 200, limit: 60 }]);
    fused.length = 0;
    await store.search(ask(250));
    expect(fused).toEqual([{ first: 250, second: 250, limit: 250 }]);
    fused.length = 0;
    await store.search(ask(5));
    expect(fused).toEqual([{ first: 20, second: 20, limit: 5 }]);
  });
});
