import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { memoryHeldDeleteCallCount } from "./stores/memory-tenant-gate.js";

const rec = { scope: "workspace" as const, workspaceId: "w", content: "synthetic note", tags: [], importance: 0.5, metadata: {} };

describe("the held delete call does not grow with a reused options object", () => {
  it("10,000 deletes with one frozen options object leave nothing held", async () => {
    const ADMIN = Object.freeze({ allTenants: true as const, actor: Object.freeze({ userId: "ops" }) });
    const store = new InMemoryMemoryStore();
    for (let i = 0; i < 10_000; i += 1) await store.delete(`absent-${i}`, ADMIN);
    expect(memoryHeldDeleteCallCount(ADMIN)).toBe(0);
  });

  it("a delete that finds a live record and one that throws leave nothing held", async () => {
    const ADMIN = Object.freeze({ allTenants: true as const, actor: Object.freeze({ userId: "ops" }) });
    const store = new InMemoryMemoryStore();
    for (let i = 0; i < 50; i += 1) { const record = await store.put(rec); await store.delete(record.id, ADMIN); }
    await expect(store.delete("x", Object.freeze({ allTenants: true as const }))).rejects.toThrow();
    const thrower = Object.freeze({ allTenants: true as const, actor: Object.freeze({ userId: "ops" }) });
    await expect(store.delete({} as unknown as string, thrower)).rejects.toThrow();
    expect(memoryHeldDeleteCallCount(ADMIN)).toBe(0);
    expect(memoryHeldDeleteCallCount(thrower)).toBe(0);
  });
});

describe("two deletes of one id that share an options object each take the call their own gate read", () => {
  it("the options are read once for each delete", async () => {
    const store = new InMemoryMemoryStore();
    const record = await store.put(rec);
    await store.tombstone(record.id, { reason: "r", allTenants: true, actor: { userId: "Cy" } });
    let reads = 0;
    const options = { actor: { userId: "Cy" }, get allTenants() { reads += 1; return true as const; } };
    expect(await Promise.all([store.delete(record.id, options), store.delete(record.id, options)])).toEqual([true, false]);
    expect(reads).toBe(2);
    expect(memoryHeldDeleteCallCount(options)).toBe(0);
  });
});
