import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createExplainableMemoryStore } from "./memory-explain.js";
import { createProvenanceStampingMemoryStore } from "./memory-provenance.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, isMemoryConnector, supportsMemoryOperationRedaction, type MemoryStore, type MemoryTenancy } from "./stores/memory.js";
import { restoreEntriesHoldTheBundle } from "./restore-entry-holds-bundle.test-support.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const identity = { ownerId: "same-user", orgId: "acme" };
const canary = "Erased wrapper label violet.";
const input = { scope: "user" as const, ...identity, content: canary, tags: [], importance: 0.5 };
type Wrap = (store: MemoryStore) => MemoryStore;
const provenance: Wrap = (store) => createProvenanceStampingMemoryStore(store);
const explain: Wrap = (store) => createExplainableMemoryStore(store);

for (const tenancy of ["single-org", "multi-tenant"] satisfies MemoryTenancy[]) {
  const tenant: Wrap = (store) => createTenantScopedMemoryStore(store, identity, { tenancy });
  // All shipped MemoryStore decorators, both orders with the tenant boundary and nested combinations.
  const wrappers: Array<[string, Wrap]> = [
    ["tenant(tenant)", (s) => tenant(tenant(s))],
    ["provenance(tenant)", (s) => provenance(tenant(s))],
    ["tenant(provenance)", (s) => tenant(provenance(s))],
    ["tenant(provenance(tenant))", (s) => tenant(provenance(tenant(s)))],
    ["provenance(tenant(provenance))", (s) => provenance(tenant(provenance(s)))],
    ["explain(tenant)", (s) => explain(tenant(s))],
    ["tenant(explain)", (s) => tenant(explain(s))],
    ["tenant(explain(tenant))", (s) => tenant(explain(tenant(s)))],
    ["explain(tenant(explain))", (s) => explain(tenant(explain(s)))],
    ["provenance(explain(tenant))", (s) => provenance(explain(tenant(s)))],
    ["explain(provenance(tenant))", (s) => explain(provenance(tenant(s)))],
    ["tenant(provenance(explain(tenant)))", (s) => tenant(provenance(explain(tenant(s))))]
  ];
  describe.each(["in-memory", "file"])(`erasure wrapper obligations (${tenancy}, %s)`, (backend) => {
    async function open() {
      if (backend === "in-memory") {
        const store = new InMemoryMemoryStore({ tenancy });
        return { store, reopen: () => store };
      }
      const dir = await mkdtemp(path.join(tmpdir(), "omega-wrapper-erasure-"));
      dirs.push(dir);
      const file = path.join(dir, "memory.json");
      return { store: new FileMemoryStore(file, { tenancy, encryption: false }), reopen: () => new FileMemoryStore(file, { tenancy, encryption: false }) };
    }
    describe.each(wrappers)("%s", (_name, wrap) => {
      it.each(["live", "deleted", "snapshot-only"])("retains %s link obligations without lending graph authority", async (state) => {
        if (state === "snapshot-only") restoreEntriesHoldTheBundle();
        const { store, reopen } = await open();
        const view = wrap(store);
        const own = await view.put(input);
        const foreign = await store.put({ ...input, orgId: "globex", content: "Foreign endpoint must remain." });
        const link = await store.createLink({ sourceId: own.id, targetId: foreign.id, kind: "supports", label: canary });
        if (state === "snapshot-only") await store.restoreSnapshot(await store.exportSnapshot());
        if (state !== "live") await store.deleteLink(link.id);
        const linkAudit = await store.listOperations({ linkId: link.id });
        if (state === "snapshot-only") {
          const listOperations = store.listOperations.bind(store);
          vi.spyOn(store, "listOperations").mockImplementation(async (filter) =>
            (await listOperations(filter)).filter((op) => op.kind.startsWith("snapshot.")));
        }
        const receipt = await verifiablyDeleteMemory(view, own.id);
        expect(receipt).toMatchObject({ found: true, deleted: true, verified: false, auditContentResidual: true, physicalResidual: false, cascadedLinkIds: [], danglingLinkIds: [] });
        expect(receipt.auditEntriesRedacted).toBeGreaterThan(0);
        expect(JSON.stringify(receipt)).not.toContain(link.id);
        expect(JSON.stringify(receipt)).not.toContain(foreign.id);
        expect(isMemoryConnector(view)).toBe(false);
        for (const method of ["listLinks", "deleteLink", "listOperations", "restoreSnapshot", "exportSnapshot"]) expect(method in view).toBe(false);
        vi.restoreAllMocks();
        const persisted = reopen();
        expect(await persisted.listOperations({ linkId: link.id })).toEqual(linkAudit);
        expect(JSON.stringify(await persisted.listOperations())).toContain(canary);
        expect(JSON.stringify(await persisted.listOperations({ memoryId: own.id }))).not.toContain(canary);
        expect(await persisted.listLinks()).toEqual(state === "live" ? [link] : []);
        expect(await persisted.list(undefined, { identity: { ...identity, orgId: "globex" } })).toEqual([foreign]);
      });

      it("does not forward raw link-redaction authority, before or after a tenant delete", async () => {
        const { store } = await open();
        const view = wrap(store);
        const own = await view.put(input);
        const foreign = await store.put({ ...input, orgId: "globex", content: "Foreign endpoint" });
        const link = await store.createLink({ sourceId: own.id, targetId: foreign.id, kind: "supports", label: canary });
        const before = await store.listOperations({ linkId: link.id });
        if (!supportsMemoryOperationRedaction(view)) throw new Error("Missing record redaction");
        await view.redactMemoryOperations(own.id, { includeLinks: true });
        await view.delete(own.id);
        await view.redactMemoryOperations(own.id, { includeLinks: true });
        expect(await store.listOperations({ linkId: link.id })).toEqual(before);
        expect(await store.listLinks()).toEqual([link]);
      });

      it("certifies an owned record without related links, not a foreign or unknown id", async () => {
        const { store } = await open();
        const view = wrap(store);
        const own = await view.put(input);
        const foreign = await store.put({ ...input, orgId: "globex" });
        await store.createLink({ sourceId: foreign.id, targetId: foreign.id, kind: "supports", label: "Unrelated foreign label" });
        expect(await verifiablyDeleteMemory(view, own.id)).toMatchObject({ verified: true, auditContentResidual: false });
        const before = await store.listOperations();
        const links = vi.spyOn(store, "listLinks");
        const operations = vi.spyOn(store, "listOperations");
        for (const id of [foreign.id, "never-seen"]) {
          expect(await verifiablyDeleteMemory(view, id)).toMatchObject({ found: false, deleted: false, verified: false, auditContentResidual: true });
        }
        expect(links).not.toHaveBeenCalled();
        expect(operations).not.toHaveBeenCalled();
        vi.restoreAllMocks();
        expect(await store.listOperations()).toEqual(before);
      });
    });
  });
}
