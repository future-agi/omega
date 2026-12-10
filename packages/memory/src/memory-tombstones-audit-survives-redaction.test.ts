import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryOperation } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const rec = { scope: "workspace" as const, orgId: "org-a", workspaceId: "w", content: "audited note", tags: [], importance: 0.5, metadata: {} };
const admin = { reason: "decay-eviction", allTenants: true as const, actor: { agentId: "omega-memory-maintenance" } };

async function open(kind: "in-memory" | "file") {
  if (kind === "in-memory") return new InMemoryMemoryStore();
  const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-actor-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "memory.json"), {});
}
const tombstoneEntry = (operations: MemoryOperation[], id: string) => operations.find((o) => o.kind === "record.delete" && o.memoryId === id);

describe.each(["in-memory", "file"] as const)("the tombstone's audit fields survive the erasure passes (%s)", (kind) => {
  it("after the tombstone's own redaction the log still names the actor and the allTenants marker", async () => {
    const store = await open(kind);
    const record = await store.put(rec);
    await store.tombstone(record.id, admin);
    const entry = tombstoneEntry(await store.listOperations(), record.id);
    expect(entry).toMatchObject({ actorAgentId: "omega-memory-maintenance", metadata: { tombstone: true, allTenants: true } });
  });

  it("after a purge the entry still names them, and no content of the record is in the log", async () => {
    const store = await open(kind);
    const record = await store.put(rec);
    await store.tombstone(record.id, admin);
    expect(await store.purgeTombstones({ all: true })).toBe(1);
    const operations = await store.listOperations();
    expect(tombstoneEntry(operations, record.id)).toMatchObject({ actorAgentId: "omega-memory-maintenance", metadata: { allTenants: true } });
    expect(JSON.stringify(operations)).not.toContain("audited note");
  });

  it("after verifiablyDeleteMemory the receipt verifies and the entry still names them", async () => {
    const store = await open(kind);
    const record = await store.put(rec);
    await store.tombstone(record.id, admin);
    expect(await verifiablyDeleteMemory(store, record.id, { verifyAttempts: 1 })).toMatchObject({ verified: true, tombstonesErased: 1 });
    const operations = await store.listOperations();
    expect(tombstoneEntry(operations, record.id)).toMatchObject({ actorAgentId: "omega-memory-maintenance", metadata: { allTenants: true } });
    expect(JSON.stringify(operations)).not.toContain("audited note");
  });

  it("a restore writes its put entry with the caller's actor", async () => {
    const store = await open(kind);
    const record = await store.put(rec);
    await store.tombstone(record.id, admin);
    await store.restore(record.id, { allTenants: true, actor: { agentId: "ops-restorer" } });
    const restored = (await store.listOperations()).find((o) => o.kind === "record.put" && o.memoryId === record.id && o.actorAgentId === "ops-restorer");
    expect(restored).toBeDefined();
  });
});
