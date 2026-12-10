import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTenantScopedMemoryStore, FileMemoryStore, summarizeMemoryDeletionReceipt, verifiablyDeleteMemory,
  type MemoryConnector, type MemoryStore, type MemoryTenancy
} from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";

// Ruling (fi-security e4aa7fad, binding): SQLite holds no key and keeps no value derived from the content of an erased record. The deletion receipt
// follows: `contentSha256` is absent, and the receipt stays `verified: true`, because "no key, no digest" is not an unresolvable store. A sealed
// `FileMemoryStore` keeps its keyed digest through the same wrappers. Synthetic fixtures only; no live provider.

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const identity = { ownerId: "receipt-owner", orgId: "receipt-org" };
const actor = { agentId: "receipt-agent", userId: "receipt-user" };
const input = { ...identity, scope: "user" as const, content: "RECEIPT_CANARY_1 receipt record text", tags: [], importance: 0.5 };
const plainSha256 = createHash("sha256").update(JSON.stringify(input.content)).digest("hex");
const plainSha256Raw = createHash("sha256").update(input.content).digest("hex");

async function open(backend: "sqlite" | "file", tenancy: MemoryTenancy) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-receipt-")); dirs.push(dir);
  const store = backend === "file" ? new FileMemoryStore(path.join(dir, "memory.json"), { tenancy }) : await SqliteMemoryStore.open(path.join(dir, "memory.db"), { tenancy });
  return { store, close: () => { if (store instanceof SqliteMemoryStore) store.close(); } };
}

/** The surfaces a caller of `verifiablyDeleteMemory` holds: the store, an administrator Proxy over it, or a tenant view of it. A multi-tenant store lists only for an identity or an administrator. */
const surfaces = (tenancy: MemoryTenancy): readonly ("raw" | "administrator" | "tenant")[] => tenancy === "multi-tenant" ? ["administrator", "tenant"] : ["raw", "administrator", "tenant"];
function surface(store: MemoryConnector, tenancy: MemoryTenancy, boundary: "raw" | "administrator" | "tenant"): MemoryStore {
  if (boundary === "raw") return store;
  if (boundary === "tenant") return createTenantScopedMemoryStore(store, identity, { tenancy });
  return new Proxy(store, { get(inner, key) {
    if (key === "list") return (scope: Parameters<MemoryStore["list"]>[0]) => inner.list(scope, { allTenants: true });
    if (key === "delete") return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) => inner.delete(id, { ...opts, actor, allTenants: true });
    const value = Reflect.get(inner, key); return typeof value === "function" ? value.bind(inner) : value;
  } });
}

for (const tenancy of ["single-org", "multi-tenant"] as const) {
  describe(`${tenancy} deletion receipt of a SqliteMemoryStore`, () => {
    it.each(surfaces(tenancy))("%s surface: no contentSha256, still verified", async (boundary) => {
      const { store, close } = await open("sqlite", tenancy);
      try {
        const record = await store.put(input, { actor });
        const receipt = await verifiablyDeleteMemory(surface(store, tenancy, boundary), record.id);
        expect(receipt).toMatchObject({ found: true, deleted: true, verified: true, auditContentResidual: false, physicalResidual: false });
        expect(Object.hasOwn(receipt, "contentSha256")).toBe(false);
        expect(receipt.auditVerificationReason).toBeUndefined(); // "no key" is not "unresolvable": the receipt names no unresolved-store reason
        const text = JSON.stringify(receipt) + summarizeMemoryDeletionReceipt(receipt);
        expect(text).not.toContain(plainSha256); expect(text).not.toContain(plainSha256Raw);
        expect(text).not.toContain("sha256=");
      } finally { close(); }
    });
  });

  describe(`${tenancy} deletion receipt of a sealed FileMemoryStore keeps its keyed digest`, () => {
    it.each(surfaces(tenancy))("%s surface: a keyed contentSha256, not the plain one", async (boundary) => {
      const { store, close } = await open("file", tenancy);
      try {
        const record = await store.put(input, { actor });
        const receipt = await verifiablyDeleteMemory(surface(store, tenancy, boundary), record.id);
        expect(receipt).toMatchObject({ verified: true });
        expect(receipt.contentSha256).toMatch(/^[0-9a-f]{64}$/);
        expect([plainSha256, plainSha256Raw]).not.toContain(receipt.contentSha256);
        expect(receipt.auditVerificationReason).toBeUndefined();
      } finally { close(); }
    });
  });
}

describe("a forwarding wrapper keeps each store's key state in its receipt", () => {
  it("a Proxy that forwards to a sealed FileMemoryStore keeps the keyed digest, and one over a SqliteMemoryStore gains none", async () => {
    const sealed = await open("file", "single-org");
    const sqlite = await open("sqlite", "single-org");
    try {
      // A Proxy over the store that answers a symbol with a value of its own wherever the proxy rules allow it. The store's key-source token is non-configurable,
      // so the proxy hands back the real one; no value of the proxy's own becomes a key source, and none removes one.
      const forwarding = (store: MemoryConnector): MemoryStore => new Proxy(store, { get(inner, key) {
        if (typeof key === "symbol" && Reflect.getOwnPropertyDescriptor(inner, key)?.configurable !== false) return { forged: true };
        const value = Reflect.get(inner, key); return typeof value === "function" ? value.bind(inner) : value;
      } });
      const fileRecord = await sealed.store.put(input, { actor });
      const sqliteRecord = await sqlite.store.put(input, { actor });
      const fromFile = await verifiablyDeleteMemory(forwarding(sealed.store), fileRecord.id);
      const fromSqlite = await verifiablyDeleteMemory(forwarding(sqlite.store), sqliteRecord.id);
      expect(fromFile).toMatchObject({ verified: true });
      expect(fromFile.contentSha256).toMatch(/^[0-9a-f]{64}$/);
      expect([plainSha256, plainSha256Raw]).not.toContain(fromFile.contentSha256);
      expect(fromFile.auditVerificationReason).toBeUndefined();
      expect(fromSqlite).toMatchObject({ verified: true });
      expect(Object.hasOwn(fromSqlite, "contentSha256")).toBe(false);
      expect(fromSqlite.auditVerificationReason).toBeUndefined();
    } finally { sealed.close(); sqlite.close(); }
  });
});
