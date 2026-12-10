import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createMemorySnapshotBundle, createProvenanceStampingMemoryStore, createTenantScopedMemoryStore, verifiablyDeleteMemory, type MemoryStore } from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const canary = "Sqlite audit payload violet canary";
const identity = { ownerId: "owner", orgId: "acme" };
const input = { ...identity, scope: "user" as const, content: canary, tags: [], importance: 0.5 };
function administrator<T extends MemoryStore>(store: T): T {
  return new Proxy(store, { get(target, key) {
    if (key === "list") return (scope: Parameters<MemoryStore["list"]>[0], opts: Parameters<MemoryStore["list"]>[1]) => target.list(scope, { ...opts, allTenants: true });
    if (key === "delete") return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) => target.delete(id, { ...opts, allTenants: true, actor: { userId: "fixture-administrator" } });
    const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
  } });
}
for (const tenancy of ["single-org", "multi-tenant"] as const) {
  describe(`${tenancy} SQLite every audit field`, () => {
    it("rewrites metadata-only rows as well as nested metadata snapshots", async () => {
      const raw = await SqliteMemoryStore.open(":memory:", { tenancy });
      try {
        const record = await raw.put(input);
        const bundle = await raw.exportSnapshot();
        await raw.restoreSnapshot(createMemorySnapshotBundle({ ...bundle, operations: [{
          id: "metadata-only", kind: "link.create", createdAt: "2026-01-01T00:00:00Z",
          metadata: { memoryId: record.id, note: canary, labels: [canary] }
        }] }), { replaceOperations: true, actor: { userId: "fixture-administrator" } });
        expect((await raw.listOperations()).find((operation) => operation.id === "metadata-only")?.metadata?.note).toBe(canary);
        expect(await verifiablyDeleteMemory(administrator(raw), record.id)).toMatchObject({ verified: true, auditContentResidual: false });
        expect(JSON.stringify(await raw.listOperations())).not.toContain(canary);
      } finally { raw.close(); }
    });
    it.each(["raw", "tenant", "nested"])("scrubs link actor metadata and persisted bytes (%s)", async (boundary) => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-payload-")); dirs.push(dir);
      const file = path.join(dir, "memory.db");
      const raw = await SqliteMemoryStore.open(file, { tenancy });
      try {
        const tenant = createTenantScopedMemoryStore(raw, identity, { tenancy });
        const view = boundary === "raw" ? administrator(raw) : boundary === "tenant" ? tenant : createTenantScopedMemoryStore(createProvenanceStampingMemoryStore(tenant), identity, { tenancy });
        const record = await view.put(input);
        const link = await raw.createLink({ sourceId: record.id, targetId: record.id, kind: "supports", label: canary }, { metadata: { memoryId: record.id, copiedContent: canary, labels: [canary] } });
        if (boundary !== "raw") {
          await raw.deleteLink(link.id);
          await raw.redactMemoryOperations(record.id, { includeLinks: true });
        }
        expect(await verifiablyDeleteMemory(view, record.id)).toMatchObject({ verified: true, auditContentResidual: false, physicalResidual: false });
        expect(JSON.stringify(await raw.listOperations())).not.toContain(canary);
        expect(await raw.redactMemoryOperations(record.id, { includeLinks: true })).toBe(0);
      } finally { raw.close(); }
      const reopened = await SqliteMemoryStore.open(file, { tenancy });
      try { expect(JSON.stringify(await reopened.listOperations())).not.toContain(canary); }
      finally { reopened.close(); }
      expect((await readFile(file)).includes(Buffer.from(canary))).toBe(false);
    });
    it.each(["raw", "tenant"])("does not certify metadata-only residuals (%s)", async (boundary) => {
      const raw = await SqliteMemoryStore.open(":memory:", { tenancy });
      try {
        const view = boundary === "raw" ? administrator(raw) : createTenantScopedMemoryStore(raw, identity, { tenancy });
        const record = await view.put(input);
        const original = raw.listOperations.bind(raw);
        const spy = vi.spyOn(raw, "listOperations").mockImplementation(async (filter) => [...await original(filter), {
          id: "residual", kind: "link.create", createdAt: "2026-01-01T00:00:00Z", metadata: { memoryId: record.id, note: canary }
        }]);
        try { expect(await verifiablyDeleteMemory(view, record.id)).toMatchObject({ verified: false, auditContentResidual: true }); }
        finally { spy.mockRestore(); }
      } finally { raw.close(); }
    });
  });
}
