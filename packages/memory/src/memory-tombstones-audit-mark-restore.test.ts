import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createMemorySnapshotBundle, FileMemoryStore, InMemoryMemoryStore, type MemoryOperation } from "./stores/memory.js";

const ERASURE_CANARY = "MARK-RESTORE-CANARY-HERON-6204";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const base = { scope: "workspace" as const, workspaceId: "w", tags: [], importance: 0.5, metadata: {} };

async function open(kind: "in-memory" | "file") {
  if (kind === "in-memory") return { store: new InMemoryMemoryStore(), file: undefined };
  const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-mark-restore-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { store: new FileMemoryStore(file), file };
}

describe.each(["in-memory", "file"] as const)("a restore that replaces the log does not carry the tombstone audit mark (%s)", (kind) => {
  it("an entry copied from a store's own tombstone entry is erased with its record", async () => {
    const source = await open(kind);
    const parked = await source.store.put({ ...base, content: "synthetic parked note" });
    await source.store.tombstone(parked.id, { reason: "r", allTenants: true, actor: { userId: "ops" } });
    const written = (await source.store.listOperations()).find((o) => o.kind === "record.delete" && o.memoryId === parked.id);
    const copied = structuredClone(written) as unknown as MemoryOperation;
    // The attacker keeps a real mark read from the log and attaches payload to an entry for the same memory id.
    const forged = { ...copied, id: "memop_forged", actorUserId: ERASURE_CANARY, metadata: { ...(copied.metadata as object), identity: { note: ERASURE_CANARY } } } as unknown as MemoryOperation;
    const target = await open(kind);
    const snapshot = (await target.store.exportSnapshot()).snapshot;
    const bundle = createMemorySnapshotBundle({ snapshot, records: [{ ...parked, id: parked.id, content: "synthetic parked note" }], blocks: [], operations: [forged] });
    await target.store.restoreSnapshot(bundle, { replaceOperations: true });
    expect(await verifiablyDeleteMemory(target.store, parked.id, { verifyAttempts: 1 })).toMatchObject({ verified: true });
    expect(JSON.stringify(await target.store.listOperations())).not.toContain(ERASURE_CANARY);
    if (target.file !== undefined) expect(await readFile(target.file, "utf8")).not.toContain(ERASURE_CANARY);
  });
});
