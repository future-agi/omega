import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createExplainableMemoryStore, createProvenanceStampingMemoryStore, createTenantScopedMemoryStore, verifiablyDeleteMemory } from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const canary = "Sqlite linked erasure violet canary.";
const identity = { ownerId: "same-user", orgId: "acme" };
const input = { scope: "user" as const, ...identity, content: canary, tags: [], importance: 0.5 };
async function file() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-link-erasure-"));
  dirs.push(dir);
  return path.join(dir, "memory.db");
}

describe("SQLite connector link erasure", () => {
  it.each(["live", "deleted", "snapshot"])("scrubs %s link audits before certifying, including database bytes", async (state) => {
    const db = await file();
    const store = await SqliteMemoryStore.open(db);
    try {
      const record = await store.put(input);
      const other = await store.put({ ...input, content: "Other endpoint" });
      const link = await store.createLink({ sourceId: record.id, targetId: other.id, kind: "supports", label: canary });
      if (state === "snapshot") await store.restoreSnapshot(await store.exportSnapshot());
      if (state === "deleted") await store.deleteLink(link.id);
      const receipt = await verifiablyDeleteMemory(store, record.id);
      expect(receipt).toMatchObject({ verified: true, auditContentResidual: false, physicalResidual: false });
      expect(JSON.stringify(await store.listOperations())).not.toContain(canary);
    } finally { store.close(); }
    const reopened = await SqliteMemoryStore.open(db);
    try { expect(JSON.stringify(await reopened.listOperations())).not.toContain(canary); }
    finally { reopened.close(); }
    expect((await readFile(db)).includes(Buffer.from(canary))).toBe(false);
  });

  for (const tenancy of ["single-org", "multi-tenant"] as const) {
    it.each(["provenance", "explain"])(`${tenancy} retains obligations through nested %s wrappers`, async (wrapper) => {
      const store = await SqliteMemoryStore.open(await file(), { tenancy });
      try {
        const tenant = createTenantScopedMemoryStore(store, identity, { tenancy });
        const proxy = wrapper === "provenance" ? createProvenanceStampingMemoryStore(tenant) : createExplainableMemoryStore(tenant);
        const view = createTenantScopedMemoryStore(proxy, identity, { tenancy });
        const record = await view.put(input);
        await store.createLink({ sourceId: record.id, targetId: record.id, kind: "supports", label: canary });
        const receipt = await verifiablyDeleteMemory(view, record.id);
        expect(receipt).toMatchObject({ found: true, deleted: true, verified: false, auditContentResidual: true, cascadedLinkIds: [], danglingLinkIds: [] });
        expect(JSON.stringify(await store.listOperations())).toContain(canary);
      } finally { store.close(); }
    });
  }
});
