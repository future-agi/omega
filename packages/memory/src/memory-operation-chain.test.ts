/**
 * cap:354 (chaining) — the operation log can be checked against a hash chain recorded earlier: a removed
 * middle entry, a reorder or an edit is caught, while redacting content for erasure is not mistaken for
 * tampering.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MemoryOperationChainError,
  memoryContentSha256,
  memoryOperationChain,
  memorySnapshotBundleFingerprint,
  redactMemoryOperationContent,
  verifyMemoryOperationChain,
  type MemoryConnector,
  type MemoryOperation
} from "./index.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function stores(): Promise<Array<[string, MemoryConnector]>> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-op-chain-"));
  dirs.push(dir);
  return [
    ["InMemoryMemoryStore", new InMemoryMemoryStore()],
    ["FileMemoryStore", new FileMemoryStore(path.join(dir, "memory.json"))]
  ];
}

const fact = (content: string) => ({ scope: "workspace" as const, workspaceId: "acme", content, tags: [], importance: 0.5 });

async function threeOperations(store: MemoryConnector): Promise<MemoryOperation[]> {
  await store.put(fact("first"));
  await store.put(fact("second"));
  await store.put(fact("third"));
  return store.listOperations();
}

describe("memoryOperationChain", () => {
  it("links each hash to the one before it", async () => {
    const [[, store]] = await stores();
    const operations = await threeOperations(store!);
    const chain = memoryOperationChain(operations);
    expect(chain.version).toBe("sha256-v2");
    expect(chain.hashes).toHaveLength(3);
    for (const hash of chain.hashes) expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(chain.hashes).size).toBe(3);
    expect(chain.head).toBe(chain.hashes[2]);
    expect(memoryOperationChain([])).toEqual({ version: "sha256-v2", hashes: [], head: null });
  });

  it("detects a removed middle entry, a reorder and an edit", async () => {
    for (const [name, store] of await stores()) {
      const operations = await threeOperations(store);
      const chain = memoryOperationChain(operations);
      expect(verifyMemoryOperationChain(operations, chain), name).toEqual({ ok: true, checked: 3 });
      const removed = verifyMemoryOperationChain([operations[0]!, operations[2]!], chain);
      expect(removed, name).toMatchObject({ ok: false, index: 1 });
      const reordered = verifyMemoryOperationChain([operations[1]!, operations[0]!, operations[2]!], chain);
      expect(reordered, name).toMatchObject({ ok: false, index: 0 });
      const edited = operations.map((op, i) => (i === 1 ? { ...op, after: { ...op.after, content: "changed" } } : op));
      expect(verifyMemoryOperationChain(edited, chain), name).toMatchObject({ ok: false, index: 1 });
    }
  });

  it("proves a later log still starts with the log a head was recorded for", async () => {
    for (const [name, store] of await stores()) {
      const earlier = memoryOperationChain(await threeOperations(store));
      await store.put(fact("fourth"));
      const later = await store.listOperations();
      expect(verifyMemoryOperationChain(later, earlier, { prefix: true }), name).toEqual({ ok: true, checked: 3 });
      expect(verifyMemoryOperationChain(later, earlier), name).toMatchObject({ ok: false, index: 3 });
      expect(verifyMemoryOperationChain(later.slice(1), earlier, { prefix: true }), name).toMatchObject({ ok: false, index: 0 });
    }
  });

  it("is changed by an erase, which keeps a keyed digest or none; the plain redaction transform leaves it unchanged", async () => {
    for (const [name, store] of await stores()) {
      const record = await store.put(fact("erase me"));
      await store.put(fact("keep me"));
      const original = await store.listOperations();
      const before = memoryOperationChain(original);
      expect(await store.redactMemoryOperations(record.id), name).toBe(1);
      const redacted = await store.listOperations();
      expect(redacted[0]?.after, name).toBeUndefined();
      if (name === "InMemoryMemoryStore") expect(redacted[0]?.metadata, name).toEqual({ redacted: true }); // no data key: no digest is kept
      else expect(redacted[0]?.metadata?.afterSha256, name).toMatch(/^[0-9a-f]{64}$/);
      expect(verifyMemoryOperationChain(redacted, before), name).toMatchObject({ ok: false, index: 0 }); // the head verifies through the store's re-anchor (memory-erased-digests-keyed.test.ts)
      const plain = redactMemoryOperationContent(original[0]!); // the plain transform keeps every digest the chain commits to
      expect(verifyMemoryOperationChain([plain as MemoryOperation, original[1]!], before), name).toEqual({ ok: true, checked: 2 });
    }
  });

  it("verifies the original v1 actor and metadata rule, including legacy content-redacted entries", async () => {
    const operation: MemoryOperation = { id: "legacy-operation", kind: "record.put", createdAt: "2026-01-01T00:00:00Z",
      memoryId: "legacy-record", actorAgentId: "legacy-agent", actorUserId: "legacy-user", after: { content: "legacy text" }, metadata: { note: "legacy note" } };
    const afterSha256 = memoryContentSha256(operation.after!);
    const { after: _after, ...entry } = operation;
    const hash = memoryContentSha256({ version: "sha256-v1", previous: null, entry: { ...entry, afterSha256 } });
    const chain = { version: "sha256-v1" as const, hashes: [hash], head: hash };
    expect(verifyMemoryOperationChain([operation], chain)).toEqual({ ok: true, checked: 1 });
    expect(verifyMemoryOperationChain([{ ...entry, metadata: { ...entry.metadata, redacted: true, afterSha256 } }], chain)).toEqual({ ok: true, checked: 1 });
    expect(verifyMemoryOperationChain([operation, operation], chain, { prefix: true })).toEqual({ ok: true, checked: 1 });
    expect(verifyMemoryOperationChain([{ ...operation, actorUserId: "changed" }], chain)).toMatchObject({ ok: false, index: 0 });
    expect(verifyMemoryOperationChain([{ ...operation, metadata: { note: "changed" } }], chain)).toMatchObject({ ok: false, index: 0 });
    expect(verifyMemoryOperationChain([], { version: "sha256-v1", hashes: [], head: null })).toEqual({ ok: true, checked: 0 });
    for (const [, store] of await stores()) {
      const bundle = await store.exportSnapshot();
      const legacy = { ...bundle, operations: [operation], operationChain: chain };
      await store.restoreSnapshot({ ...legacy, fingerprint: memorySnapshotBundleFingerprint(legacy) }, { replaceOperations: true });
      expect(verifyMemoryOperationChain(await store.listOperations(), chain, { prefix: true })).toEqual({ ok: true, checked: 1 });
    }
  });

  it("commits v2 to actor and metadata digests, before and after redaction", async () => {
    for (const [, store] of await stores()) {
      const record = await store.put(fact("private"), { actor: { agentId: "writer-agent", userId: "writer-user", metadata: { note: "private note" } } });
      const original = await store.listOperations();
      const chain = memoryOperationChain(original);
      for (const edited of [{ ...original[0]!, actorAgentId: "changed" }, { ...original[0]!, actorUserId: "changed" }, { ...original[0]!, metadata: { note: "changed" } }]) {
        expect(verifyMemoryOperationChain([edited], chain)).toMatchObject({ ok: false, index: 0 });
      }
      const plain = redactMemoryOperationContent(original[0]!); // the plain transform keeps every digest the chain commits to
      expect(verifyMemoryOperationChain([plain as MemoryOperation], chain)).toEqual({ ok: true, checked: 1 });
      for (const key of ["actorAgentIdSha256", "actorUserIdSha256", "metadataSha256", "afterSha256"]) {
        expect(verifyMemoryOperationChain([{ ...plain, metadata: { ...plain.metadata, [key]: "0".repeat(64) } } as MemoryOperation], chain)).toMatchObject({ ok: false, index: 0 });
      }
      await store.redactMemoryOperations(record.id); // an erase keeps keyed digests (a store with a data key) or none, and the chain commits to what it keeps
      const [redacted] = await store.listOperations();
      const erased = memoryOperationChain([redacted!]);
      expect(erased.head).not.toBe(chain.head);
      for (const key of Object.keys(redacted!.metadata ?? {}).filter((entry) => entry.endsWith("Sha256"))) {
        expect(verifyMemoryOperationChain([{ ...redacted!, metadata: { ...redacted!.metadata, [key]: "0".repeat(64) } }], erased), key).toMatchObject({ ok: false, index: 0 });
      }
    }
  });

  it("refuses a chain of an unknown version instead of reporting a mismatch", () => {
    expect(() => verifyMemoryOperationChain([], { version: "sha256-v9" as "sha256-v1", hashes: [], head: null }))
      .toThrow(/Unsupported memory operation chain version/);
  });
});

describe("a snapshot bundle's operation chain on restore", () => {
  it("is covered by the fingerprint, checked on restore, and overridden only by allowFingerprintMismatch", async () => {
    for (const [name, store] of await stores()) {
      await store.put(fact("audit"));
      const bundle = await store.exportSnapshot({ includeOperationChain: true });
      expect(bundle.operationChain?.head, name).toBe(bundle.operationChain?.hashes.at(-1));
      const stripped = { ...bundle };
      delete (stripped as { operationChain?: unknown }).operationChain;
      expect(memorySnapshotBundleFingerprint(stripped), name).not.toBe(bundle.fingerprint);
      const edited = { ...bundle, operations: bundle.operations.slice(1) };
      const reFingerprinted = { ...edited, fingerprint: memorySnapshotBundleFingerprint(edited) };
      await expect(store.restoreSnapshot(reFingerprinted, { replaceOperations: true }), name)
        .rejects.toBeInstanceOf(MemoryOperationChainError);
      await store.restoreSnapshot(reFingerprinted, { replaceOperations: true, allowFingerprintMismatch: true });
      expect((await store.listOperations()).map((op) => op.kind).at(-1), name).toBe("snapshot.restore");
      const unknown = { ...bundle, operationChain: { ...bundle.operationChain!, version: "sha256-v9" as "sha256-v1" } };
      await expect(store.restoreSnapshot(unknown, { allowFingerprintMismatch: true }), name).rejects.toThrow(/Unsupported/);
    }
  });

  it("hashes redaction-stable entries with the same digest the redaction keeps", async () => {
    const [[, store]] = await stores();
    const record = await store!.put(fact("digest"));
    const [put] = await store!.listOperations();
    expect(put?.memoryId).toBe(record.id);
    expect(redactMemoryOperationContent(put!).metadata.afterSha256, "the plain transform").toBe(memoryContentSha256(put!.after!));
    await store!.redactMemoryOperations(record.id);
    const [redacted] = await store!.listOperations();
    expect(redacted?.metadata, "an erase of a store with no data key keeps no digest").toEqual({ redacted: true });
  });
});
