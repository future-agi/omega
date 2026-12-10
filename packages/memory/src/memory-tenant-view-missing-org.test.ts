/**
 * A tenant view whose identity names no orgId must not see a record that names an organization
 * (outside `global`). Found by Studio's rig run: its serve path never sets orgId, so an org-less
 * caller listed another organization's records for the same session and owner.
 */
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, createTenantScopedMemoryStore, type MemoryRecord, type MemoryTenancy } from "./index.js";

async function seeded(): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore();
  const base = { kind: "semantic", tags: [], importance: 0.5 } as const;
  await store.put({ ...base, scope: "session", sessionId: "s1", ownerId: "u1", orgId: "org-b", content: "org B session fact" } as never);
  await store.put({ ...base, scope: "session", sessionId: "s1", ownerId: "u1", content: "org-less session fact" } as never);
  await store.put({ ...base, scope: "user", ownerId: "u1", orgId: "org-b", content: "org B user fact" } as never);
  await store.put({ ...base, scope: "global", content: "shared global fact" } as never);
  return store;
}
const contents = (records: MemoryRecord[]): string[] => records.map((record) => record.content).sort();

describe("tenant view with no orgId (fail closed on org-scoped records)", () => {
  it("RED: an org-less identity cannot list another organization's session record", async () => {
    const view = createTenantScopedMemoryStore(await seeded(), { sessionId: "s1", ownerId: "u1" });
    expect(contents(await view.list())).not.toContain("org B session fact");
  });

  it("RED: an org-less identity cannot list another organization's user record", async () => {
    const view = createTenantScopedMemoryStore(await seeded(), { ownerId: "u1" });
    expect(contents(await view.list())).not.toContain("org B user fact");
  });

  it("RED: an org-less identity cannot search into another organization's session record", async () => {
    const view = createTenantScopedMemoryStore(await seeded(), { sessionId: "s1", ownerId: "u1" });
    const found = await view.search({ text: "fact", scopes: ["session"], limit: 10 } as never);
    expect(found.map((result) => result.record.content)).not.toContain("org B session fact");
  });

  it("CONTROL: global and org-less records stay visible to an org-less identity", async () => {
    const view = createTenantScopedMemoryStore(await seeded(), { sessionId: "s1", ownerId: "u1" });
    const seen = contents(await view.list());
    expect(seen).toContain("shared global fact");
    expect(seen).toContain("org-less session fact");
  });

  it("CONTROL: the record's own organization still sees it", async () => {
    const view = createTenantScopedMemoryStore(await seeded(), { sessionId: "s1", ownerId: "u1", orgId: "org-b" });
    expect(contents(await view.list())).toContain("org B session fact");
  });

  it("CONTROL: a different organization never sees it", async () => {
    const view = createTenantScopedMemoryStore(await seeded(), { sessionId: "s1", ownerId: "u1", orgId: "org-a" });
    expect(contents(await view.list())).not.toContain("org B session fact");
  });
});

const TENANCIES = ["single-org", "multi-tenant"] as const;

async function administratorSeeded(tenancy: MemoryTenancy) {
  const store = new InMemoryMemoryStore({ tenancy, embedder: null, lexical: null });
  const base = { scope: "user" as const, tags: [], importance: 0.5 };
  const inA = await store.put({ ...base, ownerId: "u1", orgId: "org-a", content: "org A user fact" });
  const inB = await store.put({ ...base, ownerId: "u1", orgId: "org-b", content: "org B user fact" });
  const other = await store.put({ ...base, ownerId: "u2", orgId: "org-b", content: "other owner's fact" });
  return { store, inA, inB, other };
}

describe("explicit allTenants administration with no filter orgId", () => {
  it.each(TENANCIES)("RED2: allTenants administrator list keeps an owner-only filter across organizations (%s)", async (tenancy) => {
    const { store } = await administratorSeeded(tenancy);
    expect(contents(await store.list(undefined, { identity: { ownerId: "u1" }, allTenants: true }))).toEqual([
      "org A user fact", "org B user fact"
    ]);
    // A named organization still narrows the administrator's filter.
    expect(contents(await store.list(undefined, { identity: { ownerId: "u1", orgId: "org-a" }, allTenants: true }))).toEqual([
      "org A user fact"
    ]);
  });

  it.each(TENANCIES)("RED2: allTenants audited delete keeps an owner-only filter across organizations (%s)", async (tenancy) => {
    const { store, inA, inB, other } = await administratorSeeded(tenancy);
    const identity = { ownerId: "u1" };
    const actor = { userId: "platform-admin" };
    await expect(store.delete(inA.id, { identity, allTenants: true })).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
    expect(await store.delete(inB.id, { identity: { ...identity, orgId: "org-a" }, allTenants: true, actor })).toBe(false);
    expect(await store.delete(other.id, { identity, allTenants: true, actor })).toBe(false);
    for (const record of [inA, inB]) {
      expect(await store.delete(record.id, { identity, allTenants: true, actor }), record.content).toBe(true);
    }
    expect(contents(await store.list(undefined, { allTenants: true }))).toEqual(["other owner's fact"]);
    const audit = (await store.listOperations()).filter((entry) => entry.kind === "record.delete");
    expect(audit.map((entry) => entry.memoryId)).toEqual([inA.id, inB.id]);
    for (const entry of audit) {
      expect(entry).toMatchObject({
        kind: "record.delete", actorUserId: actor.userId,
        metadata: { allTenants: true, deletedCount: 1, identity }
      });
    }
  });

  it("CONTROL: identity and query fields cannot grant administrative visibility to an ordinary caller", async () => {
    const { store, inA } = await administratorSeeded("single-org");
    const flags = { allTenants: true, administratorAcrossTenants: true };
    const identity = { ownerId: "u1", ...flags };
    expect(await store.list(undefined, { identity })).toEqual([]);
    expect(await store.list(undefined, { identity, allTenants: false })).toEqual([]);
    expect(await store.search({ text: "fact", scopes: ["user"], ownerId: "u1", ...flags })).toEqual([]);
    expect(await store.delete(inA.id, { identity, actor: { userId: "platform-admin" } })).toBe(false);
    const view = createTenantScopedMemoryStore(store, identity);
    expect(await view.list(undefined, { allTenants: true })).toEqual([]);
    expect(await view.search({ text: "fact", scopes: ["user"], ...flags })).toEqual([]);
    await expect(view.delete(inA.id, { allTenants: true, actor: { userId: "platform-admin" } })).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
  });
});
