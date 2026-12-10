import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { memoryOperationHasErasureResidual } from "./stores/memory-audit-erasure.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryConnector, type MemoryOperation, type MemoryStore } from "./stores/memory.js";

// Review P3-4: the residual a verify reports and the redaction a erase runs share one scope. A neighbour record's own `record.*` entry that
// holds a ref to the erased id (an id with tags, a fingerprint or metadata) is the neighbour's data: a writer of another tenant or scope
// can plant it, and the redaction never clears it, so it must not keep the victim's receipt at `verified: false`.

const ANA = "mem_ana";
const CONTENT = "Ana ERASURE_CANARY_1";
const TAG = "ERASURE_CANARY_2";
const PLANTED = "ERASURE_CANARY_6";
const at = "2026-11-22T00:00:00.000Z";

const entry = (operation: Partial<MemoryOperation> & { kind: string }): MemoryOperation => ({ id: "memop_1", createdAt: at, ...operation }) as MemoryOperation;
const ref = { id: ANA, tags: [PLANTED], fingerprint: "ab12cd34", metadata: { n: 1 } };

describe("memoryOperationHasErasureResidual scope (P3-4)", () => {
  it("does not count a neighbour's own record entry that holds a ref to the erased id", () => {
    expect(memoryOperationHasErasureResidual(entry({ kind: "record.put", memoryId: "mem_bo", after: { id: "mem_bo", metadata: { ref } } as never }), ANA)).toBe(false);
  });
  it("counts the erased record's own entry and a snapshot entry that hold such a ref", () => {
    expect(memoryOperationHasErasureResidual(entry({ kind: "record.update", memoryId: ANA, after: { note: { ref } } as never }), ANA)).toBe(true);
    expect(memoryOperationHasErasureResidual(entry({ kind: "snapshot.create", after: { records: [ref] } as never }), ANA)).toBe(true);
  });
  it("still counts content of the erased record, a link to it and an embedded copy in a neighbour's entry", () => {
    expect(memoryOperationHasErasureResidual(entry({ kind: "record.put", memoryId: "mem_bo", after: { copy: { id: ANA, content: CONTENT } } as never }), ANA)).toBe(true);
    expect(memoryOperationHasErasureResidual(entry({ kind: "link.create", linkId: "l1", after: { sourceId: ANA, targetId: "mem_bo" } as never }), ANA)).toBe(true);
  });
});

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const tenants = { a: { orgId: "org-a", ownerId: "owner-a" }, b: { orgId: "org-b", ownerId: "owner-b" } };
const agentA = { ...tenants.a, agentId: "agent-a" }; // the same tenant, which can also read and write its agent scope

async function open(backend: "memory" | "file") {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-neighbour-ref-")); dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const options = { tenancy: "multi-tenant" as const };
  const store = backend === "memory" ? new InMemoryMemoryStore(options) : new FileMemoryStore(file, options);
  return { store, file, options };
}

function administrator(store: MemoryConnector): MemoryStore {
  return new Proxy(store as MemoryStore, { get(inner, key) {
    if (key === "list") return (scope: Parameters<MemoryStore["list"]>[0]) => inner.list(scope, { allTenants: true });
    if (key === "delete") return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) => inner.delete(id, { ...opts, allTenants: true, actor: { userId: "fixture-administrator" } });
    const value = Reflect.get(inner, key); return typeof value === "function" ? value.bind(inner) : value;
  } });
}

for (const backend of ["memory", "file"] as const) {
  describe(`${backend} store: a neighbour's planted ref does not block a verified erase (P3-4)`, () => {
    it.each(["administrator", "tenant"] as const)("another tenant's record that holds a ref to the erased id (%s)", async (boundary) => {
      const { store, file, options } = await open(backend);
      const viewA = createTenantScopedMemoryStore(store, tenants.a, options), viewB = createTenantScopedMemoryStore(store, tenants.b, options);
      const ana = await viewA.put({ ...tenants.a, scope: "user", content: CONTENT, tags: [TAG], importance: 0.5 });
      await viewB.put({ ...tenants.b, scope: "user", content: "Bo keeps a plain note", tags: [], importance: 0.5, metadata: { ref: { ...ref, id: ana.id } } });

      const receipt = await verifiablyDeleteMemory(boundary === "administrator" ? administrator(store) : viewA, ana.id, { verifyAttempts: 1 });
      expect(receipt).toMatchObject({ verified: true, auditContentResidual: false });
      const log = JSON.stringify(await store.listOperations());
      for (const text of [CONTENT, TAG]) expect(log).not.toContain(text);
      if (backend === "file") for (const text of [CONTENT, TAG]) expect((await readFile(file)).includes(Buffer.from(text))).toBe(false);
    });

    it("a record in another scope of the same tenant that holds a ref to the erased id", async () => {
      const { store, file, options } = await open(backend);
      const viewA = createTenantScopedMemoryStore(store, agentA, options);
      const ana = await viewA.put({ ...tenants.a, scope: "user", content: CONTENT, tags: [TAG], importance: 0.5 });
      await viewA.put({ ...agentA, scope: "agent", content: "Bo keeps a plain note", tags: [], importance: 0.5, metadata: { ref: { ...ref, id: ana.id } } });

      expect(await verifiablyDeleteMemory(viewA, ana.id, { verifyAttempts: 1 })).toMatchObject({ verified: true, auditContentResidual: false });
      const log = JSON.stringify(await store.listOperations());
      for (const text of [CONTENT, TAG]) expect(log).not.toContain(text);
      if (backend === "file") for (const text of [CONTENT, TAG]) expect((await readFile(file)).includes(Buffer.from(text))).toBe(false);
    });
  });
}
