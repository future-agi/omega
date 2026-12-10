import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, supportsMemoryOperationRedaction, type MemoryStore, type MemoryTenancy } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const identity = { ownerId: "same-user", orgId: "acme" };
const content = "The tenant-owned erasure canary is purple.";
const input = { scope: "user" as const, ...identity, content, tags: [], importance: 0.5 };

for (const tenancy of ["single-org", "multi-tenant"] satisfies MemoryTenancy[]) {
  describe.each(["in-memory", "file"])(`tenant erasure (${tenancy}, %s)`, (backend) => {
    async function open() {
      if (backend === "in-memory") {
        const store = new InMemoryMemoryStore({ tenancy });
        return { store, reopen: () => store };
      }
      const dir = await mkdtemp(path.join(tmpdir(), "omega-tenant-erasure-"));
      dirs.push(dir);
      const file = path.join(dir, "memory.json");
      return { store: new FileMemoryStore(file, { tenancy, encryption: false }), reopen: () => new FileMemoryStore(file, { tenancy, encryption: false }) };
    }

    it("scrubs prior put snapshots before reporting an owned erasure audit-complete", async () => {
      const { store, reopen } = await open();
      const view = createTenantScopedMemoryStore(store, identity);
      const record = await view.put(input);
      expect(JSON.stringify(await store.listOperations())).toContain(content);
      const receipt = await verifiablyDeleteMemory(view, record.id);
      expect(receipt).toMatchObject({ found: true, deleted: true, verified: true, auditContentResidual: false });
      expect(receipt.auditEntriesRedacted).toBeGreaterThan(0);
      const persisted = reopen();
      const entries = (await persisted.listOperations()).filter((entry) => entry.memoryId === record.id);
      expect(entries.some((entry) => entry.kind === "record.put")).toBe(true);
      expect(JSON.stringify(entries)).not.toContain(content);
      expect(await persisted.list(undefined, { identity })).toEqual([]);
    });

    it("keeps declined audit erasure visible as residual, then lets the deleting view scrub it", async () => {
      const { store } = await open();
      const view = createTenantScopedMemoryStore(store, identity);
      const record = await view.put(input);
      const receipt = await verifiablyDeleteMemory(view, record.id, { redactAuditContent: false });
      expect(receipt).toMatchObject({ found: true, deleted: true, auditContentResidual: true, auditEntriesRedacted: 0 });
      expect(JSON.stringify(await store.listOperations())).toContain(content);
      expect(supportsMemoryOperationRedaction(view)).toBe(true);
      if (!supportsMemoryOperationRedaction(view)) throw new Error("redaction capability missing");
      // 0537f419 V3 + f3235d83: the declined erase deleted the record without its place, so the id is unplaced: the deleting view's redaction writes none of its own entries (counted, never written).
      expect(await view.redactMemoryOperations(record.id)).toBe(0);
      expect(JSON.stringify(await store.listOperations())).toContain(content);
    });

    it("does not lend post-delete redaction authority to another view", async () => {
      const { store } = await open();
      const owner = createTenantScopedMemoryStore(store, identity);
      const foreign = createTenantScopedMemoryStore(store, { ...identity, orgId: "globex" });
      const unseen = createTenantScopedMemoryStore(store, identity);
      const record = await owner.put(input);
      expect(await foreign.delete(record.id)).toBe(false);
      expect(await owner.delete(record.id)).toBe(true);
      for (const view of [foreign, unseen]) {
        if (!supportsMemoryOperationRedaction(view)) throw new Error("redaction capability missing");
        expect(await view.redactMemoryOperations(record.id)).toBe(0);
        expect(await view.redactMemoryOperations("never-seen")).toBe(0);
      }
      expect(JSON.stringify(await store.listOperations())).toContain(content);
      if (!supportsMemoryOperationRedaction(owner)) throw new Error("redaction capability missing");
      expect(await owner.redactMemoryOperations(record.id)).toBe(0); // 0537f419 V3 + f3235d83: a plain delete leaves the id unplaced: the owner's redaction writes none of its own entries either (counted, never written)
      expect(JSON.stringify(await store.listOperations())).toContain(content);
    });

    it("forwards an owned erasure through nested tenant views", async () => {
      const { store } = await open();
      const inner = createTenantScopedMemoryStore(store, identity, { tenancy });
      const view = createTenantScopedMemoryStore(inner, identity, { tenancy });
      const record = await view.put(input);
      const receipt = await verifiablyDeleteMemory(view, record.id);
      expect(receipt.auditEntriesRedacted).toBeGreaterThan(0);
      expect(receipt.auditContentResidual).toBe(false);
      expect(JSON.stringify(await store.listOperations())).not.toContain(content);
    });
  });
}

it.each(["false", "throw"])("a delete returning %s grants no authority to redact after an independent deletion", async (failure) => {
  const inner = new InMemoryMemoryStore();
  const record = await inner.put(input);
  const store: MemoryStore & { redactMemoryOperations(id: string): Promise<number> } = {
    put: inner.put.bind(inner), search: inner.search.bind(inner), list: inner.list.bind(inner),
    delete: async () => { if (failure === "throw") throw new Error("delete failed"); return false; },
    redactMemoryOperations: inner.redactMemoryOperations.bind(inner)
  };
  const view = createTenantScopedMemoryStore(store, identity);
  if (failure === "throw") await expect(view.delete(record.id)).rejects.toThrow("delete failed");
  else expect(await view.delete(record.id)).toBe(false);
  await inner.delete(record.id);
  if (!supportsMemoryOperationRedaction(view)) throw new Error("redaction capability missing");
  expect(await view.redactMemoryOperations(record.id)).toBe(0);
  expect(JSON.stringify(await inner.listOperations())).toContain(content);
});
