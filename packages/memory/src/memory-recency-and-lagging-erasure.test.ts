/**
 * Acceptance findings (memory lane): the recall context gave the model no way to tell which of two
 * conflicting records is newer, and the erasure receipt said `verified:false` on an eventually
 * consistent store (Pinecone) whose list lagged the delete by a few seconds.
 */
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, buildContextPack, renderContextPack, type MemoryStore } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";

describe("recall context shows when each record was written", () => {
  it("prints the record's date and tells the model the newest record wins", async () => {
    const store = new InMemoryMemoryStore();
    const old = await store.put({ scope: "user", content: "The user's manager is Priya Raman.", tags: [], importance: 0.5, ownerId: "u" } as never);
    const results = await store.search({ text: "manager", scopes: ["user"], ownerId: "u", limit: 5 } as never);
    const text = renderContextPack(buildContextPack(results));
    expect(text).toContain(`written=${old.updatedAt}`);
    expect(text).toMatch(/newest/i);
  });
});

describe("erasure receipt on an eventually consistent store", () => {
  it("re-checks a lagging list before reporting verified:false", async () => {
    const inner = new InMemoryMemoryStore();
    const rec = await inner.put({ scope: "workspace", workspaceId: "w", content: "temp fact", tags: [], importance: 0.5 } as never);
    const ghost = (await inner.list()).find((r) => r.id === rec.id)!;
    let staleReads = 2;
    const lagging = new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === "list") {
          return async () => {
            const real = await target.list();
            if (staleReads > 0 && real.every((r) => r.id !== rec.id)) {
              staleReads -= 1;
              return [...real, ghost];
            }
            return real;
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      }
    }) as unknown as MemoryStore;
    // first list() (finding the target) is real; later ones lag twice.
    const receipt = await verifiablyDeleteMemory(lagging, rec.id, { verifyRetryDelayMs: 1 });
    expect(receipt.verified).toBe(true);
  });

  it("still reports verified:false when the record never goes away", async () => {
    const inner = new InMemoryMemoryStore();
    const rec = await inner.put({ scope: "workspace", workspaceId: "w", content: "stuck", tags: [], importance: 0.5 } as never);
    const ghost = (await inner.list())[0]!;
    const stuck = new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === "list") return async () => [...(await target.list()), ghost];
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      }
    }) as unknown as MemoryStore;
    const receipt = await verifiablyDeleteMemory(stuck, rec.id, { verifyRetryDelayMs: 1 });
    expect(receipt.verified).toBe(false);
  });
});

describe("recall context under answerFromRecalledEvidence shows when each record was written", () => {
  it("prints the record's write date without treating import order as factual truth", async () => {
    const store = new InMemoryMemoryStore();
    const old = await store.put({ scope: "user", content: "The user's manager is Priya Raman.", tags: [], importance: 0.5, ownerId: "u" } as never);
    const results = await store.search({ text: "manager", scopes: ["user"], ownerId: "u", limit: 5 } as never);
    const text = renderContextPack(buildContextPack(results, { answerFromRecalledEvidence: true }));
    expect(text).toContain(`recorded-at=${old.updatedAt}`);
    expect(text).toContain(`[mem:${old.id}]`);
    expect(text).toContain(old.content);
    expect(text).toContain("resolve conflicts from evidence, not import order");
    expect(text).not.toMatch(/newest.*wins/i);
  });
});
