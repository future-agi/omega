import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { memoryOperationHasErasureContent } from "./stores/memory-audit-erasure.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryOperation, type MemoryPortableState } from "./stores/memory.js";

const ERASURE_CANARY = "MARK-FORGERY-CANARY-OSPREY-3318";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
/** What a reader of the public source computes: the mark of an earlier release, over a public constant and the memory id. */
const publicMark = (id: string): string => createHash("sha256").update(`omega-memory-tombstone-audit:v1:${id}`).digest("hex");
const when = "2026-03-01T00:00:00.000Z";
const record = { id: "m1", scope: "workspace" as const, workspaceId: "w", content: `${ERASURE_CANARY} record`, tags: [], importance: 0.5, metadata: {}, createdAt: when, updatedAt: when };
const lookAlike = (mark: string = publicMark("m1")): MemoryOperation => ({
  id: "memop_forged", kind: "record.delete", createdAt: when, memoryId: "m1", actorUserId: ERASURE_CANARY,
  metadata: { tombstone: true, tombstoneAuditMark: mark, identity: { note: ERASURE_CANARY } }
}) as unknown as MemoryOperation;
const bundle = (operations: MemoryOperation[]): MemoryPortableState => ({ records: [record], blocks: [], links: [], operations });

async function open(kind: "in-memory" | "file") {
  if (kind === "in-memory") return { store: new InMemoryMemoryStore(), file: undefined };
  const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-mark-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { store: new FileMemoryStore(file), file };
}

describe("the tombstone audit mark is not claimable by imported data", () => {
  it("an entry with the public mark and content in its metadata is erasure content", () => {
    expect(memoryOperationHasErasureContent(lookAlike(), "m1")).toBe(true);
  });

  describe.each(["in-memory", "file"] as const)("an imported look-alike entry (%s)", (kind) => {
    it("is redacted on erase and the clean verification passes", async () => {
      const { store, file } = await open(kind);
      await store.importPortableState(bundle([lookAlike()]));
      expect(await verifiablyDeleteMemory(store, "m1", { verifyAttempts: 1 })).toMatchObject({ verified: true });
      expect(JSON.stringify(await store.listOperations())).not.toContain(ERASURE_CANARY);
      if (file !== undefined) expect(await readFile(file, "utf8")).not.toContain(ERASURE_CANARY);
    });

    it("is stored without a tombstone audit mark", async () => {
      const { store } = await open(kind);
      await store.importPortableState(bundle([lookAlike()]));
      const imported = (await store.listOperations()).find((operation) => operation.id === "memop_forged");
      expect(JSON.stringify(imported)).not.toContain("tombstoneAuditMark");
    });
  });

  it("the store's own tombstone entry is still kept as written after an erase", async () => {
    const { store } = await open("in-memory");
    const parked = await store.put({ scope: "workspace", workspaceId: "w", content: "synthetic parked note", tags: [], importance: 0.5, metadata: {} });
    await store.tombstone(parked.id, { reason: "r", allTenants: true, actor: { userId: "ops" } });
    expect(await verifiablyDeleteMemory(store, parked.id, { verifyAttempts: 1 })).toMatchObject({ verified: true });
    const entry = (await store.listOperations()).find((operation) => operation.kind === "record.delete" && operation.memoryId === parked.id);
    expect(entry).toMatchObject({ actorUserId: "ops", metadata: { tombstone: true, allTenants: true } });
  });
});
