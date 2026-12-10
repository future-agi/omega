import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTenantScopedMemoryStore, verifiablyDeleteMemory, type MemoryStore } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// Review P3-4: a neighbour record's own entry that holds a ref to the erased id (an id with tags, a fingerprint or metadata) is the
// neighbour's data. A writer of another tenant or scope can plant it, and the redaction never clears it, so it must not keep the
// victim's receipt at `verified: false`, and the erase must leave none of the erased record's own text or tags behind.

const CONTENT = "Ana ERASURE_CANARY_1";
const TAG = "ERASURE_CANARY_2";
const tenants = { a: { orgId: "org-a", ownerId: "owner-a" }, b: { orgId: "org-b", ownerId: "owner-b" } };
const agentA = { ...tenants.a, agentId: "agent-a" }; // the same tenant, which can also read and write its agent scope
const options = { tenancy: "multi-tenant" as const };
const ref = (id: string) => ({ id, tags: ["ERASURE_CANARY_6"], fingerprint: "ab12cd34", metadata: { n: 1 } });

function administrator(store: SqliteMemoryStore): MemoryStore {
  return new Proxy(store as unknown as MemoryStore, { get(inner, key) {
    if (key === "list") return (scope: Parameters<MemoryStore["list"]>[0]) => inner.list(scope, { allTenants: true });
    if (key === "delete") return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) => inner.delete(id, { ...opts, allTenants: true, actor: { userId: "fixture-administrator" } });
    const value = Reflect.get(inner, key); return typeof value === "function" ? value.bind(inner) : value;
  } });
}

async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir)) if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  return hits;
}

describe("SqliteMemoryStore: a neighbour's planted ref does not block a verified erase (P3-4)", () => {
  it.each(["administrator", "tenant"] as const)("another tenant's record that holds a ref to the erased id (%s)", { timeout: 60_000 }, async (boundary) => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-neighbour-ref-"));
    try {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"), options);
      const viewA = createTenantScopedMemoryStore(store, tenants.a, options), viewB = createTenantScopedMemoryStore(store, tenants.b, options);
      const ana = await viewA.put({ ...tenants.a, scope: "user", content: CONTENT, tags: [TAG], importance: 0.5 });
      await viewB.put({ ...tenants.b, scope: "user", content: "Bo keeps a plain note", tags: [], importance: 0.5, metadata: { ref: ref(ana.id) } });

      const receipt = await verifiablyDeleteMemory(boundary === "administrator" ? administrator(store) : viewA, ana.id, { verifyAttempts: 1 });
      expect(receipt).toMatchObject({ verified: true, auditContentResidual: false });
      const log = JSON.stringify(await store.listOperations());
      for (const text of [CONTENT, TAG]) expect(log).not.toContain(text);
      store.close();
      for (const text of [CONTENT, TAG]) expect(await filesContaining(dir, text)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a record in another scope of the same tenant that holds a ref to the erased id", { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-neighbour-ref-"));
    try {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"), options);
      const viewA = createTenantScopedMemoryStore(store, agentA, options);
      const ana = await viewA.put({ ...tenants.a, scope: "user", content: CONTENT, tags: [TAG], importance: 0.5 });
      await viewA.put({ ...agentA, scope: "agent", content: "Bo keeps a plain note", tags: [], importance: 0.5, metadata: { ref: ref(ana.id) } });

      expect(await verifiablyDeleteMemory(administrator(store), ana.id, { verifyAttempts: 1 })).toMatchObject({ verified: true, auditContentResidual: false });
      const log = JSON.stringify(await store.listOperations());
      for (const text of [CONTENT, TAG]) expect(log).not.toContain(text);
      store.close();
      for (const text of [CONTENT, TAG]) expect(await filesContaining(dir, text)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
