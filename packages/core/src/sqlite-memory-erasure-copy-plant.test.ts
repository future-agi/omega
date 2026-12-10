import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTenantScopedMemoryStore, verifiablyDeleteMemory, type MemoryStore } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// fi-security ruling 53fc2a45 on a SQLite store. A SQLite store has no key material, so it keeps no value derived from the erased content:
// a content copy planted in another tenant's or scope's record does not hold the verify (it cannot be matched by text), a derived copy in
// the erased record's own tenant and scope is still found, and no file of the store holds a digest of the erased content.

const ANA = "Ana ERASURE_CANARY_1";
const OTHER = "Cy writes different text ERASURE_CANARY_3";
const tenants = { a: { orgId: "org-a", ownerId: "owner-a" }, c: { orgId: "org-c", ownerId: "owner-c" } };
const agentA = { ...tenants.a, agentId: "agent-a" };
const options = { tenancy: "multi-tenant" as const };

function administrator(store: SqliteMemoryStore): MemoryStore {
  return new Proxy(store as unknown as MemoryStore, { get(inner, key) {
    if (key === "list") return (scope: Parameters<MemoryStore["list"]>[0]) => inner.list(scope, { allTenants: true });
    if (key === "delete") return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) => inner.delete(id, { ...opts, allTenants: true, actor: { userId: "fixture-administrator" } });
    const value = Reflect.get(inner, key); return typeof value === "function" ? value.bind(inner) : value;
  } });
}

/** Every common unkeyed digest of `text`: hex (both cases) and base64 of sha256, sha1 and md5. */
const unkeyedDigests = (text: string): string[] => ["sha256", "sha1", "md5"].flatMap((algorithm) => {
  const digest = createHash(algorithm).update(text, "utf8").digest();
  return [digest.toString("hex"), digest.toString("hex").toUpperCase(), digest.toString("base64"), digest.toString("base64url")];
});

async function withStore(run: (store: SqliteMemoryStore, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-copy-plant-"));
  try { await run(await SqliteMemoryStore.open(join(dir, "mem.db"), options), dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

describe("SqliteMemoryStore: content copies of the erased id (fi-security 53fc2a45)", () => {
  it.each(["administrator", "tenant"] as const)("a cross-tenant plant with different text does not keep the erase unverified (%s)", { timeout: 60_000 }, async (boundary) => {
    await withStore(async (store) => {
      const viewA = createTenantScopedMemoryStore(store, tenants.a, options), viewC = createTenantScopedMemoryStore(store, tenants.c, options);
      const ana = await viewA.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
      await viewC.put({ ...tenants.c, scope: "user", content: "Cy keeps a plain note", tags: [], importance: 0.5, metadata: { plant: { id: ana.id, content: OTHER } } });
      const receipt = await verifiablyDeleteMemory(boundary === "administrator" ? administrator(store) : viewA, ana.id, { verifyAttempts: 1 });
      expect(receipt).toMatchObject({ verified: true, auditContentResidual: false });
      expect(JSON.stringify(receipt)).not.toContain("ERASURE_CANARY");
      store.close();
    });
  });

  it("a cross-scope plant of the same tenant with different text does not keep the erase unverified", { timeout: 60_000 }, async () => {
    await withStore(async (store) => {
      const viewA = createTenantScopedMemoryStore(store, agentA, options);
      const ana = await viewA.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
      await viewA.put({ ...agentA, scope: "agent", content: "An agent note", tags: [], importance: 0.5, metadata: { plant: { id: ana.id, content: OTHER } } });
      expect(await verifiablyDeleteMemory(viewA, ana.id, { verifyAttempts: 1 })).toMatchObject({ verified: true, auditContentResidual: false });
      store.close();
    });
  });

  it("a plant that names the erased record's own tenant and scope in its own fields is judged by the record it sits in", { timeout: 60_000 }, async () => {
    await withStore(async (store) => {
      const viewA = createTenantScopedMemoryStore(store, tenants.a, options), viewC = createTenantScopedMemoryStore(store, tenants.c, options);
      const ana = await viewA.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
      await viewC.put({ ...tenants.c, scope: "user", content: "Cy keeps a plain note", tags: [], importance: 0.5, metadata: { plant: { id: ana.id, scope: "user", ...tenants.a, content: OTHER } } });
      expect(await verifiablyDeleteMemory(viewA, ana.id, { verifyAttempts: 1 })).toMatchObject({ verified: true, auditContentResidual: false });
      store.close();
    });
  });

  it("a cross-tenant exact-text copy does not count on a store without key material", { timeout: 60_000 }, async () => {
    await withStore(async (store) => {
      const viewA = createTenantScopedMemoryStore(store, tenants.a, options), viewC = createTenantScopedMemoryStore(store, tenants.c, options);
      const ana = await viewA.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
      await viewC.put({ ...tenants.c, scope: "user", content: "Cy keeps a plain note", tags: [], importance: 0.5, metadata: { plant: { id: ana.id, content: ANA } } });
      expect(await verifiablyDeleteMemory(viewA, ana.id, { verifyAttempts: 1 })).toMatchObject({ verified: true, auditContentResidual: false });
      store.close();
    });
  });

  it.each(["administrator", "tenant"] as const)("an in-scope derived copy of the erased content is still found by a tenant erase and scrubbed by an administrator erase (%s)", { timeout: 60_000 }, async (boundary) => {
    await withStore(async (store) => {
      const viewA = createTenantScopedMemoryStore(store, tenants.a, options);
      const ana = await viewA.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
      await viewA.put({ ...tenants.a, scope: "user", content: "A summary of Ana", tags: [], importance: 0.5, metadata: { derived: { id: ana.id, content: `${ANA} (summary)` } } });
      const receipt = await verifiablyDeleteMemory(boundary === "administrator" ? administrator(store) : viewA, ana.id, { verifyAttempts: 1 });
      // The administrator's erase also redacts the log entries that link to the id, so it scrubs the derived copy; a tenant view does not, and finds it.
      expect(receipt).toMatchObject(boundary === "tenant" ? { verified: false, auditContentResidual: true } : { verified: true, auditContentResidual: false });
      expect(JSON.stringify(receipt)).not.toContain("ERASURE_CANARY");
      if (boundary === "administrator") expect(JSON.stringify(await store.listOperations())).not.toContain("ERASURE_CANARY");
      store.close();
    });
  });

  it("after an erase, no file, log entry or wal page holds a digest of the erased content", { timeout: 60_000 }, async () => {
    await withStore(async (store, dir) => {
      const viewA = createTenantScopedMemoryStore(store, tenants.a, options), viewC = createTenantScopedMemoryStore(store, tenants.c, options);
      const ana = await viewA.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
      await viewC.put({ ...tenants.c, scope: "user", content: "Cy keeps a plain note", tags: [], importance: 0.5, metadata: { plant: { id: ana.id, content: OTHER } } });
      expect(await verifiablyDeleteMemory(viewA, ana.id, { verifyAttempts: 1 })).toMatchObject({ verified: true });
      const forms = unkeyedDigests(ANA), log = JSON.stringify(await store.listOperations());
      for (const form of forms) expect(log).not.toContain(form);
      store.close();
      for (const name of await readdir(dir)) {
        const bytes = (await readFile(join(dir, name))).toString("latin1");
        for (const form of forms) expect(bytes, `${name} holds a digest of the erased content`).not.toContain(form);
      }
    });
  });
});
