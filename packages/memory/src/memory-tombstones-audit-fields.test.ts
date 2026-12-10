import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { memoryOperationHasErasureContent } from "./stores/memory-audit-erasure.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryOperation } from "./stores/memory.js";

const ERASURE_CANARY = "AUDIT-FIELDS-CANARY-HERON-7714";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const rec = { scope: "workspace" as const, orgId: "org-a", workspaceId: "w", content: "synthetic parked note", tags: [], importance: 0.5, metadata: {} };
const admin = { reason: `user asked to hide: ${ERASURE_CANARY} reason`, allTenants: true as const, actor: { userId: "ops", metadata: { ticket: `${ERASURE_CANARY} ticket` } } };

async function open(kind: "in-memory" | "file") {
  if (kind === "in-memory") return { store: new InMemoryMemoryStore(), file: undefined };
  const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-fields-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { store: new FileMemoryStore(file), file };
}

describe.each(["in-memory", "file"] as const)("the tombstone's own audit entry keeps identifiers only (%s)", (kind) => {
  it("after an erase the log holds no caller reason text and no actor metadata", async () => {
    const { store, file } = await open(kind);
    const record = await store.put(rec);
    await store.tombstone(record.id, admin);
    const receipt = await verifiablyDeleteMemory(store, record.id, { verifyAttempts: 1 });
    expect(receipt).toMatchObject({ verified: true });
    const operations = await store.listOperations();
    expect(JSON.stringify(operations)).not.toContain(ERASURE_CANARY);
    expect(operations.find((o) => o.kind === "record.delete" && o.memoryId === record.id)).toMatchObject({ actorUserId: "ops" });
    if (file !== undefined) expect(await readFile(file, "utf8")).not.toContain(ERASURE_CANARY);
  });

  it("the entry as written carries no caller reason text and no actor metadata, and still names the actor and allTenants", async () => {
    const { store } = await open(kind);
    const record = await store.put(rec);
    await store.tombstone(record.id, admin);
    const ops = await store.listOperations();
    const entry = ops.find((o) => o.kind === "record.delete" && o.memoryId === record.id);
    expect(entry).toMatchObject({ actorUserId: "ops", metadata: { tombstone: true, allTenants: true } });
    expect(JSON.stringify(entry)).not.toContain(ERASURE_CANARY);
  });
});

describe("the exemption is not by shape alone", () => {
  const lookAlike = (metadata: Record<string, unknown>): MemoryOperation => ({
    id: "memop-hand-made", kind: "record.delete", createdAt: "2026-03-01T00:00:00.000Z", memoryId: "X", metadata: { tombstone: true, ...metadata }
  }) as unknown as MemoryOperation;

  it("a hand-made entry with content in metadata is erasure content", () => {
    expect(memoryOperationHasErasureContent(lookAlike({ note: ERASURE_CANARY }), "X")).toBe(true);
    expect(memoryOperationHasErasureContent(lookAlike({}), "X")).toBe(true);
  });

  it("an older tombstone entry with a free-text reason is redacted like content", () => {
    expect(memoryOperationHasErasureContent(lookAlike({ reason: ERASURE_CANARY, allTenants: true }), "X")).toBe(true);
  });
});
