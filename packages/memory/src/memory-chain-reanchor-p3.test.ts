/**
 * Independent-lens findings P3-2, P3-3, P3-4, P3-6 and the P3-1 diagnostics on the keyed re-anchor of the sha256-v2 operation chain.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, memoryChainReanchorVerifier, memoryOperationChain, verifyMemoryOperationChain, type MemoryOperation, type MemoryOperationChain } from "./index.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { memoryStoreAuditKey } from "./stores/memory-chain-reanchor.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const TAG_CANARY = "tag-ERASURE_CANARY_12";
const CONTENT_CANARY = "Bo keeps ERASURE_CANARY_13 under the stairs";
const base = { kind: "semantic" as const, scope: "workspace" as const, workspaceId: "w", importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const fast = { verifyAttempts: 1, verifyRetryDelayMs: 0 };

async function verifyAcross(store: object, operations: readonly MemoryOperation[], chain: MemoryOperationChain) {
  return verifyMemoryOperationChain(operations, chain, { prefix: true, reanchor: await memoryChainReanchorVerifier(store) });
}

async function seeded(options: object = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-chain-reanchor-p3-"));
  dirs.push(dir);
  const store = new FileMemoryStore(path.join(dir, "memory.json"), { embedder: null, ...options });
  await store.put({ ...base, content: "Ana likes tea", tags: ["Ana"] });
  const bo = await store.put({ ...base, content: CONTENT_CANARY, tags: [TAG_CANARY, "Bo"] });
  await store.exportSnapshot();
  const recorded = memoryOperationChain(await store.listOperations()); // the head kept elsewhere, before the erase
  return { store, bo, recorded };
}

const isAnchor = (op: MemoryOperation | null | undefined): boolean => op?.metadata?.op === "chain_reanchor";
const anchorsOf = (operations: readonly MemoryOperation[]): MemoryOperation[] => operations.filter(isAnchor);

/** The genuine log after an erase, and a copy of it with the one anchor changed by `change`. */
async function withEditedAnchor(change: (anchor: MemoryOperation) => MemoryOperation) {
  const { store, bo, recorded } = await seeded();
  await verifiablyDeleteMemory(store, bo.id, fast);
  const operations = await store.listOperations();
  expect((await verifyAcross(store, operations, recorded)).ok, "the genuine log verifies").toBe(true);
  const genuine = anchorsOf(operations);
  expect(genuine).toHaveLength(1);
  return { store, recorded, verdict: await verifyAcross(store, operations.map((op) => op === genuine[0] ? change(op) : op), recorded) };
}

describe("P3-2: every field of an anchor the verdict reads is under its MAC", () => {
  it("P3-2: an anchor whose macKey was edited does not verify", async () => {
    const { verdict } = await withEditedAnchor((anchor) => ({ ...anchor, metadata: { ...anchor.metadata!, macKey: "label" } }));
    expect(verdict.ok).toBe(false);
  });

  it("P3-2: an anchor whose id was edited does not verify", async () => {
    const { verdict } = await withEditedAnchor((anchor) => ({ ...anchor, id: "memop_edited" }));
    expect(verdict.ok).toBe(false);
  });

  it("P3-2: an anchor whose createdAt was edited does not verify", async () => {
    const { verdict } = await withEditedAnchor((anchor) => ({ ...anchor, createdAt: "2001-01-01T00:00:00.000Z" }));
    expect(verdict.ok).toBe(false);
  });
});

describe("P3-3: a failed keyed walk reports the walk's reason", () => {
  it("P3-3: a bad MAC is reported as a bad MAC, value-free", async () => {
    const { verdict, store } = await withEditedAnchor((anchor) => ({ ...anchor, metadata: { ...anchor.metadata!, mac: "0".repeat(64) } }));
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.reason).toMatch(/MAC/);
    expect(verdict.reason).not.toBe("the hash differs");
    const text = JSON.stringify(verdict);
    expect(text).not.toContain("ERASURE_CANARY");
    expect(text).not.toContain("memop");
    expect(store).toBeTruthy();
  });

  it("P3-3: an entry edited before a genuine anchor is reported by the walk, and a log with no anchor keeps the generic reason", async () => {
    const { store, bo, recorded } = await seeded();
    await verifiablyDeleteMemory(store, bo.id, fast);
    const operations = await store.listOperations();
    const edited = operations.map((op) => op.kind === "snapshot.create" ? { ...op, metadata: { ...(op.metadata ?? {}), editedBy: "attacker" } } : op);
    const walked = await verifyAcross(store, edited, recorded);
    expect(walked.ok).toBe(false);
    if (!walked.ok) expect(walked.reason).toMatch(/re-anchor/);
    const noAnchor = await verifyAcross(store, operations.filter((op) => !isAnchor(op)), recorded);
    expect(noAnchor.ok).toBe(false);
    if (!noAnchor.ok) expect(noAnchor.reason).toBe("the hash differs");
  });
});

describe("P3-4: the anchor counts chain changes, and a purge writes one anchor", () => {
  it("P3-4: the count is the entries whose digest changed, not the entries redacted", async () => {
    const { store, bo } = await seeded();
    await verifiablyDeleteMemory(store, bo.id, fast);
    const anchors = anchorsOf(await store.listOperations());
    expect(anchors).toHaveLength(1);
    expect(anchors[0]!.metadata!.count).toBe(3); // the snapshot entry, and the put and delete entries, which swap their plain digests for keyed ones
  });

  it("P3-4: a purge of 20 tombstoned records writes one anchor, and the head still verifies", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-chain-reanchor-p3-"));
    dirs.push(dir);
    const store = new FileMemoryStore(path.join(dir, "memory.json"), { embedder: null });
    const records = [];
    for (let index = 0; index < 20; index += 1) records.push(await store.put({ ...base, content: `Ana keeps note ${index}`, tags: [`tag-${index}`] }));
    for (const record of records) await store.tombstone(record.id, { reason: "decay-eviction" });
    // entries an older process left holding the tombstoned records: the purge's own redaction finds them
    await (store as unknown as { flush(change: () => void): Promise<void> }).flush(() => {
      const operations = (store as unknown as { operations: MemoryOperation[] }).operations;
      for (const record of records) operations.push({ id: `memop_left_${record.id}`, kind: "snapshot.create", createdAt: "2026-01-01T00:00:00.000Z", metadata: { records: [{ id: record.id, content: "Ana keeps a note" }] } } as MemoryOperation);
    });
    const recorded = memoryOperationChain(await store.listOperations());
    const before = anchorsOf(await store.listOperations()).length;
    expect(await (store as unknown as { purgeTombstones(options: object): Promise<number> }).purgeTombstones({ all: true })).toBe(20);
    const operations = await store.listOperations();
    expect(anchorsOf(operations).length - before, "one anchor for the whole purge").toBe(1);
    expect(JSON.stringify(operations)).not.toContain("Ana keeps a note");
    const verdict = await verifyAcross(store, operations, recorded);
    expect(verdict.ok).toBe(true);
    expect(verdict.reanchor).toBe("keyed");
  });
});

describe("P3-6: a malformed log or store fails closed", () => {
  it("P3-6: a null or undefined entry gives a failing verdict, not a TypeError", async () => {
    const { store, bo, recorded } = await seeded();
    await verifiablyDeleteMemory(store, bo.id, fast);
    const operations = await store.listOperations();
    const reanchor = await memoryChainReanchorVerifier(store);
    for (const entry of [null, undefined]) {
      for (const log of [[...operations, entry], [...operations.slice(0, recorded.hashes.length), entry, ...operations.slice(recorded.hashes.length)], [entry, ...operations]]) {
        let verdict: ReturnType<typeof verifyMemoryOperationChain> | undefined;
        expect(() => { verdict = verifyMemoryOperationChain(log as unknown as MemoryOperation[], recorded, { prefix: true, reanchor }); }).not.toThrow();
        expect(verdict?.ok).toBe(false);
        if (verdict !== undefined && !verdict.ok) expect(verdict.reason).not.toContain("memop");
      }
    }
  });

  it("P3-6: a null store gives a typed error, not a raw TypeError", async () => {
    for (const store of [null, undefined, 7, "store"]) {
      const error = await memoryChainReanchorVerifier(store as unknown as object).then(() => undefined, (caught: unknown) => caught);
      expect(error, String(store)).toBeInstanceOf(Error);
      expect((error as { code?: string }).code, String(store)).toBe("MEMORY_CHAIN_REANCHOR_STORE_INVALID");
      expect((error as Error).name, String(store)).toBe("MemoryChainReanchorStoreError");
    }
  });
});

describe("P3-1 diagnostics: a head recorded before a rewritten entry", () => {
  it("P3-1: a head that precedes a rewritten snapshot entry verifies through the keyed pair of that entry", async () => {
    const { store, bo, recorded } = await seeded(); // the head covers the first snapshot entry, which holds Bo
    await store.exportSnapshot(); // a second snapshot entry holding Bo, written after the head `recorded`
    await verifiablyDeleteMemory(store, bo.id, fast);
    const operations = await store.listOperations();
    expect(anchorsOf(operations)).toHaveLength(1);
    const verdict = await verifyAcross(store, operations, recorded);
    expect(verdict.ok).toBe(true);
    expect(verdict.reanchor).toBe("keyed");
    // a head recorded after the erase verifies
    expect((await verifyAcross(store, operations, memoryOperationChain(operations))).ok).toBe(true);
  });

  it("P3-1: an anchor an earlier release wrote has no pair for an entry written after the head, and fails with its own reason", async () => {
    const key = Buffer.alloc(32, 5);
    const { store, recorded } = await seeded({ encryption: { key: key.toString("base64") } });
    await store.exportSnapshot(); // the second snapshot entry, written after the head
    const before = await store.listOperations();
    const rewritten = before.map((op, index) => index >= 2 ? { ...op, metadata: { ...(op.metadata ?? {}), edited: true } } as MemoryOperation : op); // the entries a legacy erase would have rewritten
    const fields = { reason: "erase", count: 2, lastRewritten: before.length - 1, priorHead: memoryOperationChain(before).head!, newHead: memoryOperationChain(rewritten).head!, macKey: "store", id: "memop_legacy_anchor", createdAt: "2026-01-01T00:00:00.000Z" };
    const mac = createHmac("sha256", memoryStoreAuditKey(key, "omega.memory.chain-reanchor.v1")).update(JSON.stringify(["chain_reanchor", fields.reason, fields.count, fields.lastRewritten, fields.priorHead, fields.newHead, fields.macKey, fields.id, fields.createdAt])).digest("hex");
    const { id, createdAt, ...metadata } = { ...fields, op: "chain_reanchor", mac };
    const verdict = await verifyAcross(store, [...rewritten, { id, kind: "record.delete", createdAt, metadata } as MemoryOperation], recorded);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.reason).toMatch(/head precedes a rewritten entry/);
      expect(verdict.reason).toMatch(/record a new head/);
      expect(verdict.reason).not.toContain("ERASURE_CANARY");
    }
  });

  it("P3-1: a head whose rewritten entries all precede it still verifies through the anchor", async () => {
    const { store, bo, recorded } = await seeded();
    await verifiablyDeleteMemory(store, bo.id, fast);
    const verdict = await verifyAcross(store, await store.listOperations(), recorded);
    expect(verdict.ok).toBe(true);
    expect(verdict.reanchor).toBe("keyed");
  });
});

describe("review findings: a purge trusts only the store's own batch, and the diagnostic sees a later anchor", () => {
  it("a subclass that overrides redactMemoryOperations is called for every purged id", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-chain-reanchor-p3-"));
    dirs.push(dir);
    class Forwarding extends FileMemoryStore {
      override async redactMemoryOperations(memoryId: string, options?: { readonly includeLinks?: boolean }): Promise<number> { return super.redactMemoryOperations(memoryId, options?.includeLinks === true ? { includeLinks: true } : {}); } // drops the purge's options
    }
    const store = new Forwarding(path.join(dir, "memory.json"), { embedder: null });
    const records = [];
    for (let index = 0; index < 3; index += 1) records.push(await store.put({ ...base, content: `Ana keeps note ${index}`, tags: [`tag-${index}`] }));
    for (const record of records) await store.tombstone(record.id, { reason: "decay-eviction" });
    await (store as unknown as { flush(change: () => void): Promise<void> }).flush(() => {
      const operations = (store as unknown as { operations: MemoryOperation[] }).operations;
      records.forEach((record, index) => operations.push({ id: `memop_left_${index}`, kind: "snapshot.create", createdAt: "2026-01-01T00:00:00.000Z", metadata: { records: [{ id: record.id, content: `LEFT_${index}` }] } } as MemoryOperation));
    });
    expect(await (store as unknown as { purgeTombstones(options: object): Promise<number> }).purgeTombstones({ all: true })).toBe(3);
    const text = JSON.stringify(await store.listOperations());
    for (let index = 0; index < 3; index += 1) expect(text).not.toContain(`LEFT_${index}`);
  });

  it("a head verifies when a later anchor records the rewrite of an entry written after it", async () => {
    const { store, bo, recorded } = await seeded(); // the head covers the first snapshot, which holds Ana and Bo
    const cy = await store.put({ ...base, content: "Cy hides the boathouse key ERASURE_CANARY_16", tags: ["tag-ERASURE_CANARY_17"] });
    await store.delete(bo.id, { redactContent: true });
    await store.exportSnapshot(); // after the head: holds Ana and Cy, not Bo
    await store.redactMemoryOperations(bo.id); // anchor 1: rewrites only the snapshot before the head
    await store.redactMemoryOperations(cy.id); // anchor 2: rewrites the snapshot written after the head
    const operations = await store.listOperations();
    expect(anchorsOf(operations)).toHaveLength(2);
    const verdict = await verifyAcross(store, operations, recorded);
    expect(verdict.ok).toBe(true);
    expect(verdict.reanchor).toBe("keyed");
  });
});
