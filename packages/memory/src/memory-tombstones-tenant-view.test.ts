import { describe, expect, it } from "vitest";
import { evictDecayedMemories } from "./memory-decay-eviction.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { InMemoryMemoryStore } from "./stores/memory.js";

const DAY = 24 * 60 * 60 * 1000;
const SECRET = "ORG-A-CANARY-HERON-3318";

async function parkedForOrgA() {
  const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
  const record = await store.put({ scope: "workspace", orgId: "org-a", workspaceId: "w", content: `${SECRET} operational note`, tags: [], importance: 0.5, metadata: { omegaRetentionClass: "operational" } });
  const result = await evictDecayedMemories(store, { now: () => new Date(Date.parse(record.updatedAt) + 60 * DAY).toISOString() });
  expect(result.evicted).toEqual([record.id]);
  return { store, record };
}

describe("a tenant view erases its own tombstoned record", () => {
  it("org A's erase through its view removes the parked record and the receipt verifies", async () => {
    const { store, record } = await parkedForOrgA();
    const view = createTenantScopedMemoryStore(store, { orgId: "org-a", workspaceId: "w" }, { tenancy: "multi-tenant" });
    const receipt = await verifiablyDeleteMemory(view, record.id, { verifyAttempts: 1 });
    expect(receipt).toMatchObject({ recordId: record.id, found: true, deleted: true, verified: true, tombstonesErased: 1 });
    expect(await store.listTombstones({ allTenants: true })).toEqual([]);
    expect(await store.restore(record.id, { allTenants: true, actor: { agentId: "ops" } })).toBeUndefined();
    expect(JSON.stringify(await store.listOperations())).not.toContain(SECRET);
  });

  it("the view lists only its own tenant's tombstones, and another org's view cannot erase them", async () => {
    const { store, record } = await parkedForOrgA();
    const own = createTenantScopedMemoryStore(store, { orgId: "org-a", workspaceId: "w" }, { tenancy: "multi-tenant" }) as unknown as { listTombstones(): Promise<Array<{ id: string }>> };
    const other = createTenantScopedMemoryStore(store, { orgId: "org-b", workspaceId: "w" }, { tenancy: "multi-tenant" });
    expect((await own.listTombstones()).map((t) => t.id)).toEqual([record.id]);
    expect(await (other as unknown as typeof own).listTombstones()).toEqual([]);
    expect(await other.delete(record.id)).toBe(false);
    expect((await store.listTombstones({ allTenants: true })).map((t) => t.id)).toEqual([record.id]);
  });
});
