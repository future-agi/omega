import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createMemorySnapshotBundle, FileMemoryStore, InMemoryMemoryStore, type MemoryOperation } from "./stores/memory.js";

const ERASURE_CANARY = "ID-SET-CANARY-FINCH-4417";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const base = { scope: "workspace" as const, workspaceId: "w", tags: [], importance: 0.5, metadata: {} };
const admin = { reason: "r", allTenants: true as const, actor: { userId: "Ana" } };

// This file edits the document bytes directly, so its file store keeps clear text (the store seals by default).
const CLEAR_TEXT = { encryption: false as const };

async function open(kind: "in-memory" | "file") {
  if (kind === "in-memory") return { store: new InMemoryMemoryStore(), file: undefined as string | undefined };
  const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-id-set-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { store: new FileMemoryStore(file, CLEAR_TEXT), file };
}
const auditEntry = async (store: InMemoryMemoryStore | FileMemoryStore, id: string) =>
  (await store.listOperations()).find((o) => o.kind === "record.delete" && o.memoryId === id) as MemoryOperation;
/** A copy of a real tombstone audit entry with attached content, as a person who read the log can build it. */
const forgedFrom = (entry: MemoryOperation, id = "memop_forged"): MemoryOperation =>
  ({ ...structuredClone(entry), id, actorUserId: ERASURE_CANARY, metadata: { ...(entry.metadata as object), identity: { note: ERASURE_CANARY } } }) as unknown as MemoryOperation;

describe.each(["in-memory", "file"] as const)("only the store's own tombstone entry is exempt (%s)", (kind) => {
  it("a marked entry nested in an imported operation's payload is redacted by an erase", async () => {
    const { store, file } = await open(kind);
    const record = await store.put({ ...base, content: "synthetic parked note" });
    await store.tombstone(record.id, admin);
    const forged = forgedFrom(await auditEntry(store, record.id));
    const carrier = { id: "memop_carrier", kind: "snapshot.create", createdAt: "2026-03-01T00:00:00.000Z", after: { operations: [forged] } } as unknown as MemoryOperation;
    await store.importPortableState({ records: [], blocks: [], links: [], operations: [carrier] });
    expect(await verifiablyDeleteMemory(store, record.id, { verifyAttempts: 1 })).toMatchObject({ verified: true });
    expect(JSON.stringify(await store.listOperations())).not.toContain(ERASURE_CANARY);
    if (file !== undefined) expect(await readFile(file, "utf8")).not.toContain(ERASURE_CANARY);
  });

  it("a marked entry inside a restore's embedded bundle is redacted by an erase", async () => {
    const { store, file } = await open(kind);
    const record = await store.put({ ...base, content: "synthetic parked note" });
    await store.tombstone(record.id, admin);
    const forged = forgedFrom(await auditEntry(store, record.id));
    const bundle = createMemorySnapshotBundle({ snapshot: (await store.exportSnapshot()).snapshot, records: [], blocks: [], operations: [forged] });
    await store.restoreSnapshot(bundle, { replaceOperations: true });
    expect(await verifiablyDeleteMemory(store, record.id, { verifyAttempts: 1 })).toMatchObject({ verified: true });
    expect(JSON.stringify(await store.listOperations())).not.toContain(ERASURE_CANARY);
    if (file !== undefined) expect(await readFile(file, "utf8")).not.toContain(ERASURE_CANARY);
  });

  it("a restored entry that reuses the id of the store's tombstone entry gets no exemption", async () => {
    const { store } = await open(kind);
    const record = await store.put({ ...base, content: "synthetic parked note" });
    await store.tombstone(record.id, admin);
    const own = await auditEntry(store, record.id);
    const bundle = createMemorySnapshotBundle({ snapshot: (await store.exportSnapshot()).snapshot, records: [], blocks: [], operations: [forgedFrom(own, own.id)] });
    await store.restoreSnapshot(bundle, { replaceOperations: true });
    expect(await verifiablyDeleteMemory(store, record.id, { verifyAttempts: 1 })).toMatchObject({ verified: true });
    expect(JSON.stringify(await store.listOperations())).not.toContain(ERASURE_CANARY);
  });

  it("content attached to the store's own tombstone entry is redacted and its audit fields stay", async () => {
    const { store, file } = await open(kind);
    const record = await store.put({ ...base, content: "synthetic parked note" });
    await store.tombstone(record.id, admin);
    if (file === undefined) {
      const held = (store as unknown as { operations: MemoryOperation[] }).operations.find((o) => o.memoryId === record.id && o.kind === "record.delete") as unknown as Record<string, unknown>;
      held.before = { content: ERASURE_CANARY };
      (held.metadata as Record<string, unknown>).extra = ERASURE_CANARY;
    } else {
      const document = JSON.parse(await readFile(file, "utf8")) as { operations: Array<Record<string, any>> };
      const held = document.operations.find((o) => o.memoryId === record.id && o.kind === "record.delete")!;
      held.before = { content: ERASURE_CANARY };
      held.metadata.extra = ERASURE_CANARY;
      await writeFile(file, JSON.stringify(document));
    }
    const reopened = file === undefined ? store : new FileMemoryStore(file!, CLEAR_TEXT);
    // 0537f419 V3 + f3235d83: an in-memory store keeps no place for a parked id it erases (the parked copy is gone by the redaction), so the id is
    // unplaced there: the content attached to its own tombstone entry is counted, never written, and the receipt reads verified:false.
    expect(await verifiablyDeleteMemory(reopened, record.id, { verifyAttempts: 1 })).toMatchObject({ verified: file !== undefined });
    const kept = await auditEntry(reopened, record.id);
    expect(kept).toMatchObject({ kind: "record.delete", actorUserId: "Ana", metadata: { allTenants: true } });
    if (file === undefined) expect((await reopened.listOperations()).filter((op) => JSON.stringify(op).includes(ERASURE_CANARY)).map((op) => op.memoryId)).toEqual([record.id]);
    else expect(JSON.stringify(await reopened.listOperations())).not.toContain(ERASURE_CANARY);
    if (file !== undefined) expect(await readFile(file, "utf8")).not.toContain(ERASURE_CANARY);
  });
});

describe("a forwarding proxy of an in-memory store reaches the store's own set", () => {
  it("an erase through the proxy keeps the audit fields of the entry the store wrote", async () => {
    const store = new InMemoryMemoryStore();
    const record = await store.put({ ...base, content: "synthetic parked note" });
    await store.tombstone(record.id, admin);
    expect(await verifiablyDeleteMemory(new Proxy(store, {}), record.id, { verifyAttempts: 1 })).toMatchObject({ verified: true });
    expect(await auditEntry(store, record.id)).toMatchObject({ actorUserId: "Ana", metadata: { tombstone: true, allTenants: true } });
  });
});
