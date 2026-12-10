/**
 * fi-security ruling 2b943d39, condition 3: a keyed redaction re-anchor for the sha256-v2 operation chain.
 *
 * An erase or a tombstone rewrites already-chained entries, so a head recorded before it stops matching. The same locked publish appends
 * one value-free `chain_reanchor` entry (op, reason, count, priorHead, newHead, a MAC under a key derived from the store's data key). A head
 * recorded before the rewrite verifies through a valid anchor; an edited entry without one does not. A store with no data key
 * (`encryption: false`) reports the anchor as "unkeyed": its MAC key is a fixed label, so it is no tamper evidence.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, memoryChainReanchorVerifier, memoryOperationChain, verifyMemoryOperationChain, type MemoryOperation, type MemoryOperationChain } from "./index.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const TAG_CANARY = "tag-ERASURE_CANARY_2";
const CONTENT_CANARY = "Bo keeps ERASURE_CANARY_3 under the stairs";
const base = { kind: "semantic" as const, scope: "workspace" as const, workspaceId: "w", importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const fast = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const POSTURES = [{ name: "sealed", options: {} }, { name: "clear", options: { encryption: false } }] as const;

/** Verify `chain` against `operations` as a log that may have grown since (`prefix`), through the store's re-anchor verifier. */
async function verifyAcross(store: object, operations: readonly MemoryOperation[], chain: MemoryOperationChain) {
  return verifyMemoryOperationChain(operations, chain, { prefix: true, reanchor: await memoryChainReanchorVerifier(store) });
}

async function seeded(options: object) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-chain-reanchor-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const store = new FileMemoryStore(file, { embedder: null, ...options });
  const ana = await store.put({ ...base, content: "Ana likes tea", tags: ["Ana"] });
  const bo = await store.put({ ...base, content: CONTENT_CANARY, tags: [TAG_CANARY, "Bo"] });
  await store.exportSnapshot();
  const recorded = memoryOperationChain(await store.listOperations()); // the head kept elsewhere, before the erase
  expect(JSON.stringify(await store.listOperations())).toContain(TAG_CANARY);
  return { file, store, ana, bo, recorded };
}

const anchorsOf = (operations: readonly MemoryOperation[]): MemoryOperation[] => operations.filter((op) => op.metadata?.op === "chain_reanchor");
/** A snapshot entry edited the way an editor with no key would: one more field in its payload. */
const edited = (operations: readonly MemoryOperation[]): MemoryOperation[] => operations.map((op) =>
  op.kind === "snapshot.create" ? { ...op, metadata: { ...(op.metadata ?? {}), editedBy: "attacker" } } : op);

describe("chain re-anchor: a recorded head across an erase", () => {
  it("RED-1: a head recorded before an erase verifies through the keyed anchor (sealed store)", async () => {
    const { store, bo, recorded, file } = await seeded({});
    await verifiablyDeleteMemory(store, bo.id, fast);
    const operations = await store.listOperations();
    expect(verifyMemoryOperationChain(operations, recorded, { prefix: true }).ok, "without the anchor the head no longer verifies").toBe(false);
    const verdict = await verifyAcross(store, operations, recorded);
    expect(verdict.ok).toBe(true);
    expect(verdict.reanchor).toBe("keyed");
    const anchors = anchorsOf(operations);
    expect(anchors).toHaveLength(1);
    expect(anchors[0]!.metadata).toMatchObject({ op: "chain_reanchor", reason: "erase", macKey: "store" });
    // a store opened again from the file verifies the same head: the key is the store's, not the process's
    const reopened = new FileMemoryStore(file, { embedder: null });
    expect((await verifyAcross(reopened, await reopened.listOperations(), recorded)).ok).toBe(true);
  });

  it("RED-1b: a tombstone's redaction re-anchors with the reason tombstone", async () => {
    const { store, bo, recorded } = await seeded({});
    await store.tombstone(bo.id, { reason: "decay-eviction" });
    const operations = await store.listOperations();
    expect(anchorsOf(operations).map((op) => op.metadata?.reason)).toEqual(["tombstone"]);
    const verdict = await verifyAcross(store, operations, recorded);
    expect(verdict.ok).toBe(true);
    expect(verdict.reanchor).toBe("keyed");
  });

  it("RED-2: an edited entry with a forged anchor (wrong MAC) does not verify", async () => {
    const { store, bo, recorded } = await seeded({});
    await verifiablyDeleteMemory(store, bo.id, fast);
    const operations = await store.listOperations();
    expect((await verifyAcross(store, operations, recorded)).ok, "the genuine log verifies").toBe(true);
    const genuine = anchorsOf(operations)[0]!;
    const forged: MemoryOperation = { ...genuine, metadata: { ...genuine.metadata!, mac: "0".repeat(64) } };
    const withoutGenuine = edited(operations).filter((op) => op !== genuine);
    expect((await verifyAcross(store, [...withoutGenuine, forged], recorded)).ok, "forged MAC, edited entry").toBe(false);
    // the forger recomputes nothing the key would be needed for: a re-pointed genuine anchor fails the same way
    const repointed: MemoryOperation = { ...genuine, metadata: { ...genuine.metadata!, priorHead: "1".repeat(64) } };
    expect((await verifyAcross(store, [...withoutGenuine, repointed], recorded)).ok, "edited anchor fields").toBe(false);
    // the genuine anchor does not vouch for an entry edited after it was written
    expect((await verifyAcross(store, edited(operations), recorded)).ok, "genuine anchor, edited prefix").toBe(false);
  });

  it("RED-3: an edited entry with no anchor does not verify", async () => {
    const { store, bo, recorded } = await seeded({});
    await verifiablyDeleteMemory(store, bo.id, fast);
    const operations = await store.listOperations();
    expect((await verifyAcross(store, operations, recorded)).ok, "the genuine log verifies").toBe(true);
    const withoutAnchor = edited(operations).filter((op) => op.metadata?.op !== "chain_reanchor");
    expect((await verifyAcross(store, withoutAnchor, recorded)).ok).toBe(false);
    const dropped = operations.filter((op) => op.metadata?.op !== "chain_reanchor");
    expect((await verifyAcross(store, dropped, recorded)).ok, "the anchor removed, nothing else changed").toBe(false);
  });

  it("RED-4: the anchor carries no id, tag or canary text, and no partial field of a redacted entry", async () => {
    for (const posture of POSTURES) {
      const { store, bo, ana, file } = await seeded(posture.options);
      await verifiablyDeleteMemory(store, bo.id, fast);
      const anchors = anchorsOf(await store.listOperations());
      expect(anchors, posture.name).toHaveLength(1);
      const anchor = anchors[0]!;
      const text = JSON.stringify(anchor, (key, value: unknown) => key === "sealed" ? "<ciphertext>" : value); // a sealed pair is random base64, which holds a two-letter name by chance in about one run in five
      expect(Object.keys(anchor.metadata!).sort(), posture.name).toEqual(posture.name === "sealed" // a store with a data key holds a keyed prior head and one keyed pair per rewritten entry; a clear store holds neither
        ? ["count", "lastRewritten", "mac", "macKey", "newHead", "op", "pairs", "priorHeadMac", "reason"]
        : ["count", "lastRewritten", "mac", "macKey", "newHead", "op", "reason"]);
      expect(anchor.memoryId, posture.name).toBeUndefined();
      expect(anchor.before, posture.name).toBeUndefined();
      expect(anchor.after, posture.name).toBeUndefined();
      for (const secret of [bo.id, ana.id, TAG_CANARY, "ERASURE_CANARY", "Bo", "Ana", ...bo.tags]) expect(text, `${posture.name}: ${secret}`).not.toContain(secret);
      expect(typeof anchor.metadata!.count).toBe("number");
      if (posture.name === "clear") { // the raw bytes of a clear store are readable: the anchor line and the whole file
        const raw = await readFile(file, "utf8");
        expect(raw).toContain("chain_reanchor");
        expect(raw).not.toContain("ERASURE_CANARY");
        const stored = (JSON.parse(raw) as { operations: MemoryOperation[] }).operations.filter((op) => op.metadata?.op === "chain_reanchor");
        expect(JSON.stringify(stored)).not.toContain(bo.id); // the erased list and the delete entry name the id; the anchor does not
      }
    }
  });

  it("RED-5: a clear store reports the anchor as unkeyed, not as verified", async () => {
    const { store, bo, recorded } = await seeded({ encryption: false });
    await verifiablyDeleteMemory(store, bo.id, fast);
    const operations = await store.listOperations();
    expect(anchorsOf(operations)).toHaveLength(1);
    expect(anchorsOf(operations)[0]!.metadata!.macKey).toBe("label");
    const verdict = await verifyAcross(store, operations, recorded);
    expect(verdict.reanchor).toBe("unkeyed");
    expect(verdict.ok).toBe(false);
    // an in-memory store has no data key either
    const memory = new InMemoryMemoryStore();
    await memory.put({ ...base, content: "Ana likes tea", tags: ["Ana"] });
    const memoryBo = await memory.put({ ...base, content: CONTENT_CANARY, tags: [TAG_CANARY] });
    await memory.exportSnapshot();
    const memoryChain = memoryOperationChain(await memory.listOperations());
    await verifiablyDeleteMemory(memory, memoryBo.id, fast);
    const memoryVerdict = await verifyAcross(memory, await memory.listOperations(), memoryChain);
    expect(memoryVerdict.reanchor).toBe("unkeyed");
    expect(memoryVerdict.ok).toBe(false);
  });

  it("RED-6: the rewrite and the anchor are one publish: a failed publish leaves neither", async () => {
    const { store, bo, recorded, file } = await seeded({});
    await store.delete(bo.id, { redactContent: true });
    const cipher = (store as unknown as { cipher: { seal(clear: string): Promise<string> } }).cipher;
    const seal = cipher.seal.bind(cipher);
    cipher.seal = async () => { throw new Error("injected publish failure"); };
    await expect(store.redactMemoryOperations(bo.id)).rejects.toThrow("injected publish failure");
    for (const view of [await store.listOperations(), await new FileMemoryStore(file, { embedder: null }).listOperations()]) {
      expect(anchorsOf(view), "no anchor").toHaveLength(0);
      expect(JSON.stringify(view), "no rewrite: the snapshot entry still holds the tag").toContain(TAG_CANARY);
    }
    cipher.seal = seal;
    expect(await store.redactMemoryOperations(bo.id), "the retry rewrites").toBeGreaterThan(0);
    const operations = await store.listOperations();
    expect(anchorsOf(operations)).toHaveLength(1);
    expect(JSON.stringify(operations)).not.toContain(TAG_CANARY);
    expect((await verifyAcross(store, operations, recorded)).ok).toBe(true);
  });

  it("a head recorded between two erases verifies across the second, and so does the head before both when the second rewrote entries after it", async () => {
    const { store, bo, ana, recorded } = await seeded({});
    const cy = await store.put({ ...base, content: "Cy hides the boathouse key ERASURE_CANARY_4", tags: ["tag-ERASURE_CANARY_5"] });
    await store.exportSnapshot();
    await verifiablyDeleteMemory(store, bo.id, fast);
    const between = memoryOperationChain(await store.listOperations());
    await verifiablyDeleteMemory(store, cy.id, fast);
    const operations = await store.listOperations();
    expect(anchorsOf(operations)).toHaveLength(2);
    expect((await verifyAcross(store, operations, between)).ok, "the head between the erases").toBe(true);
    // the second erase rewrote entries written after the first head: its pairs hold them as they were
    expect((await verifyAcross(store, operations, recorded)).ok).toBe(true);
    expect(JSON.stringify(operations)).not.toContain("ERASURE_CANARY");
    expect(ana.id).toBeTruthy();
  });

  it("an edit between two anchors fails the head recorded before both", async () => {
    const { store, bo, recorded } = await seeded({});
    await verifiablyDeleteMemory(store, bo.id, fast);
    const afterFirst = await store.listOperations();
    expect((await verifyAcross(store, afterFirst, recorded)).ok).toBe(true);
    const tampered = afterFirst.map((op, index) => index === 0 ? { ...op, metadata: { ...(op.metadata ?? {}), editedBy: "attacker" } } : op);
    expect((await verifyAcross(store, tampered, recorded)).ok, "an entry before the anchor, edited").toBe(false);
  });

  it("a verdict is the default shape without a verifier, and an unchanged log verifies without one", async () => {
    const { store, bo, recorded } = await seeded({});
    expect(verifyMemoryOperationChain(await store.listOperations(), recorded)).toEqual({ ok: true, checked: recorded.hashes.length });
    await verifiablyDeleteMemory(store, bo.id, fast);
    const verdict = verifyMemoryOperationChain(await store.listOperations(), recorded, { prefix: true });
    expect(verdict.ok).toBe(false);
    expect(verdict.reanchor).toBeUndefined();
    const operations = await store.listOperations();
    expect(verifyMemoryOperationChain(operations, recorded, { reanchor: await memoryChainReanchorVerifier(store) }).ok, "the anchor needs prefix: true").toBe(false);
  });

  it("an erase swaps the plain digests of record.* entries, so it appends an anchor: a keyed store verifies the head through it, a clear store reports it unkeyed", async () => {
    for (const posture of POSTURES) {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-chain-reanchor-"));
      dirs.push(dir);
      const store = new FileMemoryStore(path.join(dir, "memory.json"), { embedder: null, ...posture.options });
      const bo = await store.put({ ...base, content: CONTENT_CANARY, tags: [TAG_CANARY] });
      const recorded = memoryOperationChain(await store.listOperations());
      await verifiablyDeleteMemory(store, bo.id, fast);
      const operations = await store.listOperations();
      expect(JSON.stringify(operations), posture.name).not.toContain(TAG_CANARY);
      expect(anchorsOf(operations), posture.name).toHaveLength(1);
      expect(verifyMemoryOperationChain(operations, recorded, { prefix: true }).ok, posture.name).toBe(false);
      const verdict = await verifyAcross(store, operations, recorded);
      expect(verdict.ok, posture.name).toBe(posture.name === "sealed");
      expect(verdict.reanchor, posture.name).toBe(posture.name === "sealed" ? "keyed" : "unkeyed");
    }
  });

  it("an entry that only looks like an anchor (a caller's actor metadata) is not read as one and does not break verification", async () => {
    const { store, bo, ana, recorded } = await seeded({});
    await verifiablyDeleteMemory(store, bo.id, fast);
    expect((await verifyAcross(store, await store.listOperations(), recorded)).ok).toBe(true);
    const lookalike = { op: "chain_reanchor", reason: "erase", count: 1, priorHead: "a".repeat(64), newHead: "b".repeat(64), mac: "c".repeat(64), macKey: "store" };
    await store.delete(ana.id, { actor: { agentId: "x", metadata: lookalike } } as never);
    const operations = await store.listOperations();
    expect(operations.some((op) => op.kind === "record.delete" && op.memoryId === ana.id && op.metadata?.op === "chain_reanchor"), "the lookalike was written").toBe(true);
    expect((await verifyAcross(store, operations, recorded)).ok).toBe(true);
    // the same fields on an entry with a record id are still not an anchor
    const widened = operations.map((op) => op.metadata?.op === "chain_reanchor" && op.memoryId === undefined ? { ...op, memoryId: ana.id } : op);
    expect((await verifyAcross(store, widened, recorded)).ok).toBe(false);
  });

  it("a malformed chain or log gives a failing verdict through the anchor path, as it does without it", async () => {
    const { store, bo, recorded } = await seeded({});
    await verifiablyDeleteMemory(store, bo.id, fast);
    const operations = await store.listOperations();
    expect((await verifyAcross(store, operations, recorded)).ok, "the genuine log verifies").toBe(true);
    const reanchor = await memoryChainReanchorVerifier(store);
    const noHashes = { version: "sha256-v2", head: recorded.head } as unknown as MemoryOperationChain;
    expect(verifyMemoryOperationChain(operations, noHashes, { prefix: true, reanchor }).ok).toBe(false);
    const wrongHead = { ...recorded, head: "f".repeat(64) };
    expect(verifyMemoryOperationChain(operations, wrongHead, { prefix: true, reanchor }).ok).toBe(false);
    const nullMetadata = [...edited(operations), { id: "m", kind: "record.delete", createdAt: "2026-01-01T00:00:00.000Z", metadata: null } as unknown as MemoryOperation];
    expect(verifyMemoryOperationChain(nullMetadata, recorded, { prefix: true, reanchor }).ok).toBe(false);
  });
});
