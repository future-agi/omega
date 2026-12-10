import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { memoryDeletionReceiptToJson, verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { createProvenanceStampingMemoryStore } from "./memory-provenance.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const canary = "Audit payload violet erasure canary";
const identity = { ownerId: "owner", orgId: "acme" };
const input = { ...identity, scope: "user" as const, content: canary, tags: [], importance: 0.5 };

// Raw multi-tenant access still requires explicit administrator authority; do not relax the store.
function administrator<T extends MemoryStore>(store: T): T {
  return new Proxy(store, { get(target, key) {
    if (key === "list") return (scope: Parameters<MemoryStore["list"]>[0], opts: Parameters<MemoryStore["list"]>[1]) => target.list(scope, { ...opts, allTenants: true });
    if (key === "delete") return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) => target.delete(id, { ...opts, allTenants: true, actor: { userId: "fixture-administrator" } });
    const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
  } });
}

for (const tenancy of ["single-org", "multi-tenant"] as const) {
  describe.each(["memory", "file"])(`${tenancy} %s audit payloads`, (backend) => {
    async function open() {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-payload-")); dirs.push(dir);
      const file = path.join(dir, "memory.json");
      const store = backend === "memory" ? new InMemoryMemoryStore({ tenancy }) : new FileMemoryStore(file, { tenancy, encryption: false });
      return { store, file, bytes: async () => backend === "file" ? readFile(file, "utf8") : JSON.stringify(await store.exportSnapshot()) };
    }
    function view(store: MemoryStore, boundary: string) {
      if (boundary === "raw") return administrator(store);
      const tenant = createTenantScopedMemoryStore(store, identity, { tenancy });
      return boundary === "tenant" ? tenant : createTenantScopedMemoryStore(createProvenanceStampingMemoryStore(tenant), identity, { tenancy });
    }
    it.each(["raw", "tenant", "nested"])("erases associated link actor metadata (%s)", async (boundary) => {
      const { store, file, bytes } = await open();
      const scoped = view(store, boundary);
      const record = await scoped.put(input);
      const link = await store.createLink({ sourceId: record.id, targetId: record.id, kind: "supports", label: canary }, { metadata: { memoryId: record.id, copiedContent: canary, labels: [canary] } });
      if (boundary !== "raw") {
        await store.deleteLink(link.id);
        await store.redactMemoryOperations(record.id, { includeLinks: true });
      }
      const receipt = await verifiablyDeleteMemory(scoped, record.id);
      expect(receipt).toMatchObject({ verified: true, auditContentResidual: false });
      expect(JSON.stringify(await store.listOperations())).not.toContain(canary);
      expect(await bytes()).not.toContain(canary);
      if (backend === "file") expect(JSON.stringify(await new FileMemoryStore(file, { tenancy, encryption: false }).listOperations())).not.toContain(canary);
    });
    it.each(["raw", "tenant", "nested"])("detects metadata-only residuals after an apparently successful scrub (%s)", async (boundary) => {
      const { store } = await open();
      const scoped = view(store, boundary);
      const record = await scoped.put(input);
      const original = store.listOperations.bind(store);
      const spy = vi.spyOn(store, "listOperations").mockImplementation(async (filter) => [...await original(filter), {
        id: "residual", kind: "link.create", createdAt: "2026-01-01T00:00:00Z",
        metadata: { copied: { memoryId: record.id, label: canary }, redacted: true }
      }]);
      try { expect(await verifiablyDeleteMemory(scoped, record.id)).toMatchObject({ verified: false, auditContentResidual: true }); }
      finally { spy.mockRestore(); }
    });
    it("scrubs a record operation's actor metadata without touching unrelated history", async () => {
      const { store, bytes } = await open();
      const record = await store.put(input, { actor: { metadata: { note: canary, labels: [canary] } } });
      const other = await store.put({ ...input, content: "unrelated" }, { actor: { metadata: { note: "keep" } } });
      const kept = await store.listOperations({ memoryId: other.id });
      expect((await verifiablyDeleteMemory(administrator(store), record.id)).verified).toBe(true);
      expect(await bytes()).not.toContain(canary);
      expect(await store.listOperations({ memoryId: other.id })).toEqual(kept);
      expect(await store.redactMemoryOperations(record.id, { includeLinks: true })).toBe(0);
    });
  });

  describe(`${tenancy} file audit verification`, () => {
    it("scrubs metadata-only entries, top-level labels and forged redaction markers", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-fields-")); dirs.push(dir);
      const file = path.join(dir, "memory.json");
      const initial = new FileMemoryStore(file, { tenancy, encryption: false });
      const record = await initial.put(input);
      const doc = JSON.parse(await readFile(file, "utf8"));
      doc.operations.push({ id: "metadata-only", kind: "record.put", createdAt: "2026-01-01T00:00:00Z", memoryId: record.id,
        label: canary, labels: [canary], actorAgentId: canary,
        metadata: { redacted: true, beforeSha256: canary, note: canary } });
      await writeFile(file, JSON.stringify(doc));
      const store = new FileMemoryStore(file, { tenancy, encryption: false });
      expect(await verifiablyDeleteMemory(administrator(store), record.id)).toMatchObject({ verified: true, auditContentResidual: false });
      expect(await readFile(file, "utf8")).not.toContain(canary);
      expect(await store.redactMemoryOperations(record.id, { includeLinks: true })).toBe(0);
    });
    it.each(["unsupported", "malformed", "primitive"])("refuses completeness for preserved %s data, raw and wrapped", async (shape) => {
      for (const boundary of ["raw", "tenant", "nested"]) {
        const dir = await mkdtemp(path.join(tmpdir(), "omega-preserved-audit-")); dirs.push(dir);
        const file = path.join(dir, "memory.json");
        const initial = new FileMemoryStore(file, { tenancy, encryption: false });
        const record = await initial.put(input);
        const doc = JSON.parse(await readFile(file, "utf8"));
        doc.operations.push(shape === "primitive" ? canary : {
          id: "unreadable", kind: shape === "unsupported" ? "link.future-copy" : "link.create",
          createdAt: shape === "malformed" ? null : "2026-01-01T00:00:00Z",
          metadata: { memoryId: record.id, label: canary }
        });
        await writeFile(file, JSON.stringify(doc));
        const raw = new FileMemoryStore(file, { tenancy, encryption: false });
        const tenant = createTenantScopedMemoryStore(raw, identity, { tenancy });
        const scoped = boundary === "raw" ? administrator(raw) : boundary === "tenant" ? tenant : createTenantScopedMemoryStore(createProvenanceStampingMemoryStore(tenant), identity, { tenancy });
        const receipt = await verifiablyDeleteMemory(scoped, record.id);
        expect(receipt).toMatchObject({ found: true, deleted: true, verified: false, auditContentResidual: true });
        expect(memoryDeletionReceiptToJson(receipt).auditVerificationReason).toMatch(/unreadable|unsupported|malformed/i);
        expect(await readFile(file, "utf8")).toContain(canary);
        const reopened = new FileMemoryStore(file, { tenancy, encryption: false }); await reopened.list(undefined, { allTenants: true });
        expect(reopened.loadReport()?.unreadable.length).toBeGreaterThan(0);
      }
    });
  });
}
