import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { summarizeMemoryDeletionReceipt, verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, isMemoryConnector, type MemoryTenancy } from "./stores/memory.js";
import { restoreEntriesHoldTheBundle } from "./restore-entry-holds-bundle.test-support.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const identity = { ownerId: "same-user", orgId: "acme" };
const canary = "The erased connector label is violet.";
const input = { scope: "user" as const, ...identity, content: canary, tags: [], importance: 0.5 };

for (const tenancy of ["single-org", "multi-tenant"] satisfies MemoryTenancy[]) {
  describe.each(["in-memory", "file"])(`tenant link erasure (${tenancy}, %s)`, (backend) => {
    async function open() {
      if (backend === "in-memory") {
        const store = new InMemoryMemoryStore({ tenancy });
        return { store, reopen: () => store };
      }
      const dir = await mkdtemp(path.join(tmpdir(), "omega-tenant-link-erasure-"));
      dirs.push(dir);
      const file = path.join(dir, "memory.json");
      return { store: new FileMemoryStore(file, { tenancy, encryption: false }), reopen: () => new FileMemoryStore(file, { tenancy, encryption: false }) };
    }

    it.each([false, true])("never calls retained links or their audit snapshots complete (nested=%s)", async (nested) => {
      const { store, reopen } = await open();
      const inner = createTenantScopedMemoryStore(store, identity, { tenancy });
      const view = nested ? createTenantScopedMemoryStore(inner, identity, { tenancy }) : inner;
      const first = await view.put(input);
      const second = await view.put({ ...input, content: "The other endpoint stays." });
      const link = await store.createLink({ sourceId: first.id, targetId: second.id, kind: "supports", label: canary });
      const receipt = await verifiablyDeleteMemory(view, first.id);
      expect(receipt).toMatchObject({ found: true, deleted: true, verified: false, auditContentResidual: true });
      expect(receipt.auditEntriesRedacted).toBeGreaterThan(0);
      expect(receipt.cascadedLinkIds).toEqual([]);
      expect(receipt.danglingLinkIds).toEqual([]); // The raw graph's ids are not tenant-visible.
      expect(isMemoryConnector(view)).toBe(false);
      expect("listLinks" in view).toBe(false);
      expect("deleteLink" in view).toBe(false);
      expect("listOperations" in view).toBe(false);
      const persisted = reopen();
      expect((await persisted.listLinks()).map((item) => item.id)).toContain(link.id);
      expect(JSON.stringify(await persisted.listOperations({ linkId: link.id }))).toContain(canary);
      expect(JSON.stringify(await persisted.listOperations({ memoryId: first.id }))).not.toContain(canary);
    });

    it("reports audit residue after an administrator removed the live link", async () => {
      const { store, reopen } = await open();
      const view = createTenantScopedMemoryStore(store, identity);
      const first = await view.put(input);
      const second = await view.put({ ...input, content: "Other endpoint" });
      const link = await store.createLink({ sourceId: second.id, targetId: first.id, kind: "supports", label: canary });
      await store.deleteLink(link.id);
      const receipt = await verifiablyDeleteMemory(view, first.id);
      expect(receipt).toMatchObject({ found: true, deleted: true, auditContentResidual: true });
      expect(JSON.stringify(await reopen().listOperations({ linkId: link.id }))).toContain(canary);
    });

    it("detects link copies retained only inside operation-log snapshot bundles", async () => {
      restoreEntriesHoldTheBundle();
      const { store } = await open();
      const view = createTenantScopedMemoryStore(store, identity);
      const first = await view.put(input);
      const second = await view.put({ ...input, content: "Other endpoint" });
      const link = await store.createLink({ sourceId: first.id, targetId: second.id, kind: "supports", label: canary });
      await store.restoreSnapshot(await store.exportSnapshot());
      await store.deleteLink(link.id);
      // Hide standalone link entries from the probe; a snapshot copy still prevents audit completeness.
      const listOperations = store.listOperations.bind(store);
      vi.spyOn(store, "listOperations").mockImplementation(async (filter) =>
        (await listOperations(filter)).filter((operation) => operation.kind.startsWith("snapshot.")));
      const receipt = await verifiablyDeleteMemory(view, first.id);
      expect(receipt).toMatchObject({ found: true, deleted: true, auditContentResidual: true });
      expect(JSON.stringify(await store.listOperations())).toContain(canary);
    });

    it("checks again after deletion rather than certifying a stale empty graph", async () => {
      const { store } = await open();
      const view = createTenantScopedMemoryStore(store, identity);
      const first = await view.put(input);
      const second = await view.put({ ...input, content: "Other endpoint" });
      const originalDelete = store.delete.bind(store);
      vi.spyOn(store, "delete").mockImplementation(async (id, options) => {
        const deleted = await originalDelete(id, options);
        await store.createLink({ sourceId: id, targetId: second.id, kind: "supports", label: canary });
        return deleted;
      });
      const receipt = await verifiablyDeleteMemory(view, first.id);
      expect(receipt).toMatchObject({ deleted: true, verified: false, auditContentResidual: true });
    });

    it("neither changes nor exposes cross-organization links", async () => {
      const { store } = await open();
      const view = createTenantScopedMemoryStore(store, identity);
      const own = await view.put(input);
      const foreign = await store.put({ ...input, orgId: "globex", content: "Foreign record must stay." });
      const link = await store.createLink({ sourceId: own.id, targetId: foreign.id, kind: "supports", label: canary });
      const before = await store.listOperations({ linkId: link.id });
      const receipt = await verifiablyDeleteMemory(view, own.id);
      expect(receipt).toMatchObject({ deleted: true, verified: false, auditContentResidual: true, cascadedLinkIds: [], danglingLinkIds: [] });
      expect(JSON.stringify(receipt)).not.toContain(link.id);
      expect(JSON.stringify(receipt)).not.toContain(foreign.id);
      expect(await store.listLinks()).toEqual([link]);
      expect(await store.listOperations({ linkId: link.id })).toEqual(before);
      expect(await store.list(undefined, { identity: { ...identity, orgId: "globex" } })).toEqual([foreign]);
    });

    it("does not inspect the graph or certify erasure for foreign and unknown ids", async () => {
      const { store } = await open();
      const view = createTenantScopedMemoryStore(store, identity);
      const foreign = await store.put({ ...input, orgId: "globex" });
      const links = vi.spyOn(store, "listLinks");
      const operations = vi.spyOn(store, "listOperations");
      for (const id of [foreign.id, "never-seen"]) {
        const receipt = await verifiablyDeleteMemory(view, id);
        expect(receipt).toMatchObject({ found: false, deleted: false, verified: false, auditContentResidual: true, cascadedLinkIds: [], danglingLinkIds: [] });
        expect(summarizeMemoryDeletionReceipt(receipt)).not.toMatch(/already absent|under this id;|another record/u);
      }
      expect(links).not.toHaveBeenCalled();
      expect(operations).not.toHaveBeenCalled();
    });

    it("does not treat unrelated foreign links as residue of an owned record", async () => {
      const { store } = await open();
      const view = createTenantScopedMemoryStore(store, identity);
      const own = await view.put(input);
      const foreign = await store.put({ ...input, orgId: "globex" });
      await store.createLink({ sourceId: foreign.id, targetId: foreign.id, kind: "supports", label: "Foreign label" });
      const receipt = await verifiablyDeleteMemory(view, own.id);
      expect(receipt).toMatchObject({ found: true, deleted: true, verified: true, auditContentResidual: false });
    });
  });
}
