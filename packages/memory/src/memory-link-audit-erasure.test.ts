import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createExplainableMemoryStore } from "./memory-explain.js";
import { createProvenanceStampingMemoryStore } from "./memory-provenance.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryConnector } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const canary = "Raw link erasure violet canary.";
const input = { scope: "user" as const, ownerId: "same-user", content: canary, tags: [], importance: 0.5 };
const wrappers: Array<[string, (s: MemoryConnector) => MemoryConnector]> = [
  ["raw", (s) => s],
  ["provenance", (s) => createProvenanceStampingMemoryStore(s)],
  ["explain", (s) => createExplainableMemoryStore(s)],
  ["provenance(explain)", (s) => createProvenanceStampingMemoryStore(createExplainableMemoryStore(s))],
  ["explain(provenance)", (s) => createExplainableMemoryStore(createProvenanceStampingMemoryStore(s))]
];

describe.each(["in-memory", "file"])("raw connector audit erasure (%s)", (backend) => {
  async function open() {
    if (backend === "in-memory") {
      const store = new InMemoryMemoryStore();
      return { store, reopen: () => store, bytes: async () => JSON.stringify(await store.exportSnapshot()) };
    }
    const dir = await mkdtemp(path.join(tmpdir(), "omega-raw-link-erasure-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    return { store: new FileMemoryStore(file, { encryption: false }), reopen: () => new FileMemoryStore(file, { encryption: false }), bytes: () => readFile(file, "utf8") };
  }
  describe.each(wrappers)("%s", (_name, wrap) => {
    it.each(["live", "deleted", "nested-snapshot"])("scrubs %s links from all retained audit copies before certification", async (state) => {
      const { store, reopen, bytes } = await open();
      const view = wrap(store);
      const own = await view.put(input);
      const other = await view.put({ ...input, content: "Unrelated record" });
      const unrelated = await store.createLink({ sourceId: other.id, targetId: other.id, kind: "supports", label: "Keep this label" });
      const unrelatedAudit = await store.listOperations({ linkId: unrelated.id });
      const link = await store.createLink({ sourceId: other.id, targetId: own.id, kind: "supports", label: canary, metadata: { note: canary } });
      if (state === "nested-snapshot") {
        await store.restoreSnapshot(await store.exportSnapshot());
        await store.restoreSnapshot(await store.exportSnapshot());
      }
      if (state === "deleted") await store.deleteLink(link.id);
      const receipt = await verifiablyDeleteMemory(view, own.id);
      expect(receipt).toMatchObject({ found: true, deleted: true, verified: true, auditContentResidual: false, physicalResidual: false });
      expect(receipt.auditEntriesRedacted).toBeGreaterThan(1);
      expect(receipt.cascadedLinkIds).toEqual(state === "deleted" ? [] : [link.id]);
      const persisted = reopen();
      expect(await persisted.listLinks()).toEqual([unrelated]);
      expect(await persisted.listOperations({ linkId: unrelated.id })).toEqual(unrelatedAudit);
      expect(JSON.stringify(await persisted.listOperations())).not.toContain(canary);
      expect(await bytes()).not.toContain(canary);
      expect(await persisted.list()).toEqual([other]);
    });

    it("does not certify a declined audit scrub", async () => {
      const { store, bytes } = await open();
      const view = wrap(store);
      const own = await view.put(input);
      await store.createLink({ sourceId: own.id, targetId: own.id, kind: "supports", label: canary });
      const receipt = await verifiablyDeleteMemory(view, own.id, { redactAuditContent: false });
      expect(receipt).toMatchObject({ verified: false, auditContentResidual: true, auditEntriesRedacted: 0 });
      expect(await bytes()).toContain(canary);
    });

    it("re-reads the audit rather than trusting a successful scrub count", async () => {
      const { store } = await open();
      const view = wrap(store);
      const own = await view.put(input);
      const link = await store.createLink({ sourceId: own.id, targetId: own.id, kind: "supports", label: canary });
      const retained = await store.listOperations({ linkId: link.id });
      const listOperations = store.listOperations.bind(store);
      vi.spyOn(store, "listOperations").mockImplementation(async (filter) => [...await listOperations(filter), ...retained]);
      const receipt = await verifiablyDeleteMemory(view, own.id);
      expect(receipt).toMatchObject({ found: true, deleted: true, verified: false, auditContentResidual: true });
      expect(receipt.auditEntriesRedacted).toBeGreaterThan(0);
      vi.restoreAllMocks();
    });
  });
});
