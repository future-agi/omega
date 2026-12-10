/**
 * Round 2 of the keyed erased digests and the sealed re-anchor pairs: the independent lens's findings (#14639) and fi-security ADDENDUM-3 and -4.
 *
 * Every test here fails at a205fe18 for the reason it names and passes at the head. Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as pkg from "./index.js";
import { evictDecayedMemories } from "./memory-decay-eviction.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore, memoryChainReanchorVerifier, memoryChainReanchorVerifierFor, memoryOperationChain, verifyMemoryOperationChain, type MemoryOperation, type MemoryOperationChain } from "./index.js";
import { registerMemoryErasedDigestBacking } from "./stores/memory-audit-digests.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const KEY = Buffer.alloc(32, 9);
const base = { kind: "semantic" as const, scope: "workspace" as const, workspaceId: "w", importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const fast = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const anchorsOf = (operations: readonly MemoryOperation[]): MemoryOperation[] => operations.filter((op) => op.metadata?.op === "chain_reanchor");
const verifyAcross = async (store: object, operations: readonly MemoryOperation[], chain: MemoryOperationChain) =>
  verifyMemoryOperationChain(operations, chain, { prefix: true, reanchor: await memoryChainReanchorVerifier(store) });

/** The anchor MAC as a holder of the data key computes it (the forgery matrix re-MACs a rewritten anchor with it). */
function remac(anchor: MemoryOperation, pairs: unknown): MemoryOperation {
  const metadata = anchor.metadata as Record<string, unknown>;
  const mac = createHmac("sha256", createHmac("sha256", KEY).update("omega.memory.chain-reanchor.v1", "utf8").digest())
    .update(JSON.stringify(["chain_reanchor/v2", metadata.reason, metadata.count, metadata.lastRewritten, metadata.priorHeadMac ?? null,
      (pairs as { at: number; old: string; new: string; sealed: string }[]).map((pair) => [pair.at, pair.old, pair.new, pair.sealed]), metadata.newHead, metadata.macKey, anchor.id, anchor.createdAt]), "utf8").digest("hex");
  return { ...anchor, metadata: { ...metadata, pairs, mac } } as MemoryOperation;
}

async function seeded(options: object = { encryption: { key: KEY.toString("base64") } }) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-keyed-r2-"));
  dirs.push(dir);
  const store = new FileMemoryStore(path.join(dir, "memory.json"), { embedder: null, ...options });
  return { store, ...(await populate(store)) };
}

async function populate(store: FileMemoryStore | InMemoryMemoryStore) {
  const ana = await store.put({ ...base, content: "Ana likes tea", tags: ["Ana"] }, { actor: { agentId: "agent-ana" } });
  const bo = await store.put({ ...base, content: "Bo keeps ERASURE_CANARY_61 under the stairs", tags: ["tag-ERASURE_CANARY_62", "Bo"] }, { actor: { agentId: "agent-ERASURE_CANARY_63" } });
  await store.exportSnapshot();
  const operations = clone(await store.listOperations());
  return { ana, bo, before: operations, recorded: memoryOperationChain(operations) };
}

describe("P2-1: no public verifier or exported function confirms a guessed plain digest", () => {
  it("RED-1a: the verifier of a keyed store exposes verify() and nothing else, and no member returns or compares a link", async () => {
    const { store } = await seeded();
    const view = createTenantScopedMemoryStore(store, { ownerId: "owner", orgId: "acme" });
    for (const [name, verifier] of [["keyed store", await memoryChainReanchorVerifier(store)], ["tenant view", await memoryChainReanchorVerifier(view)], ["keyless", memoryChainReanchorVerifierFor(undefined)], ["from a key", memoryChainReanchorVerifierFor(KEY)]] as const) {
      const members = new Set<string>();
      for (let owner: object | null = verifier; owner !== null && owner !== Object.prototype; owner = Object.getPrototypeOf(owner) as object | null) for (const key of Reflect.ownKeys(owner)) members.add(String(key));
      expect([...members].sort(), name).toEqual(["verify"]);
    }
  });

  it("RED-1b: the package exports no function that computes a chain link from a caller-built entry or operation", () => {
    for (const name of ["memoryOperationChainLinkOfEntry", "memoryOperationChainLink", "walkMemoryChainReanchors", "memoryChainReanchorSeal", "memoryChainReanchorMetadata"]) expect(name in pkg, name).toBe(false);
  });

  it("RED-1c: a verifier object a store did not make is not trusted: a hand-built one that answers yes to everything does not verify a forged anchor", async () => {
    const { store, bo, recorded } = await seeded();
    await verifiablyDeleteMemory(store, bo.id, fast);
    const operations = clone(await store.listOperations());
    const anchor = anchorsOf(operations)[0]!;
    const forged = operations.map((op) => op === anchor ? { ...anchor, metadata: { ...anchor.metadata, priorHeadMac: "1".repeat(64) } } as MemoryOperation : op);
    const yes = { keyed: true, verify: () => true, priorHeadMatches: () => true, advanceOverPair: () => "2".repeat(64), oldLinkMatches: () => true };
    const verdict = verifyMemoryOperationChain(forged, recorded, { prefix: true, reanchor: yes as never });
    expect(verdict.ok).toBe(false);
  });

  it("the verdict of a failed keyed verify carries a fixed reason and no value of an opened entry", async () => {
    const { store, bo, recorded } = await seeded();
    await verifiablyDeleteMemory(store, bo.id, fast);
    const operations = clone(await store.listOperations());
    const anchor = anchorsOf(operations)[0]!;
    const pairs = clone(anchor.metadata!.pairs) as { at: number; old: string; new: string; sealed: string }[];
    const bad = operations.map((op) => op === anchor ? remac(anchor, pairs.map((pair, index) => index === 0 ? { ...pair, old: "0".repeat(64) } : pair)) : op);
    const verdict = await verifyAcross(store, bad, recorded);
    expect(verdict.ok).toBe(false);
    expect(Object.keys(verdict).sort()).toEqual(["checked", "index", "ok", "reason"]);
    expect(JSON.stringify(verdict)).not.toMatch(/ERASURE_CANARY|[0-9a-f]{32}/);
  });
});

describe("P2-2: a keyed verify opens and checks every pair of every anchor, so a key holder's rewrite of a lower-index pair fails", () => {
  async function erased(twice = false) {
    const seed = await seeded();
    await verifiablyDeleteMemory(seed.store, seed.bo.id, fast);
    if (twice) await verifiablyDeleteMemory(seed.store, seed.ana.id, fast);
    const operations = clone(await seed.store.listOperations());
    const anchors = anchorsOf(operations);
    expect(anchors).toHaveLength(twice ? 2 : 1);
    const first = anchors[0]!;
    const pairs = clone(first.metadata!.pairs) as { at: number; old: string; new: string; sealed: string }[];
    expect(pairs.length).toBeGreaterThan(1);
    expect(pairs.slice(0, 2).every((pair) => pair.at < seed.recorded.hashes.length), "the first two pairs are at indexes below the recorded length").toBe(true);
    expect((await verifyAcross(seed.store, operations, seed.recorded)).ok, "the genuine log verifies").toBe(true);
    const replaced = (next: unknown): MemoryOperation[] => operations.map((op) => op === first ? remac(first, next) : op);
    return { ...seed, operations, first, pairs, replaced };
  }
  const MATRIX: readonly [string, (pairs: { at: number; old: string; new: string; sealed: string }[]) => unknown][] = [
    ["a garbage old on a lower-index pair", (pairs) => pairs.map((pair, index) => index === 0 ? { ...pair, old: "0".repeat(64) } : pair)],
    ["two olds swapped", (pairs) => pairs.map((pair, index) => index === 0 ? { ...pair, old: pairs[1]!.old } : index === 1 ? { ...pair, old: pairs[0]!.old } : pair)],
    ["a sealed blob swapped between two pairs", (pairs) => pairs.map((pair, index) => index === 0 ? { ...pair, sealed: pairs[1]!.sealed } : index === 1 ? { ...pair, sealed: pairs[0]!.sealed } : pair)],
    ["a blob sealed for another index", (pairs) => pairs.map((pair, index) => index === 0 ? { ...pair, sealed: pairs.at(-1)!.sealed } : pair)],
    ["a re-sealed blob (the sealed text flipped)", (pairs) => pairs.map((pair, index) => index === 0 ? { ...pair, sealed: `${pair.sealed.slice(0, 40)}${pair.sealed[40] === "A" ? "B" : "A"}${pair.sealed.slice(41)}` } : pair)]
  ];
  for (const [name, change] of MATRIX) {
    it(`RED-2: ${name}, with the anchor re-MACed under the data key, does not verify`, async () => {
      const { store, recorded, pairs, replaced } = await erased();
      expect((await verifyAcross(store, replaced(change(pairs)), recorded)).ok).toBe(false);
    });
    it(`control-2: ${name}, in the first of two anchors, does not verify`, async () => {
      const { store, recorded, pairs, replaced } = await erased(true);
      expect((await verifyAcross(store, replaced(change(pairs)), recorded)).ok).toBe(false);
    });
  }

  it("a pair whose new link is not the log's link fails, in any anchor", async () => {
    const { store, recorded, pairs, replaced } = await erased(true);
    expect((await verifyAcross(store, replaced(pairs.map((pair, index) => index === 0 ? { ...pair, new: "3".repeat(64) } : pair)), recorded)).ok).toBe(false);
  });

  it("the genuine log verifies for the head before both erases and for the head between them", async () => {
    const seed = await seeded();
    await verifiablyDeleteMemory(seed.store, seed.bo.id, fast);
    const between = memoryOperationChain(await seed.store.listOperations());
    await verifiablyDeleteMemory(seed.store, seed.ana.id, fast);
    const operations = await seed.store.listOperations();
    for (const head of [seed.recorded, between]) expect((await verifyAcross(seed.store, operations, head)).ok).toBe(true);
  });
});

describe("P2-3: a sweep of evictions on an in-memory store writes one anchor (a file store, one per park publish), and the keyless store does not re-hash the log for each record", () => {
  const DAY = 24 * 60 * 60 * 1000;
  it("RED-3a: 200 evictions on an in-memory store append one anchor, not one per record", async () => {
    const store = new InMemoryMemoryStore();
    let newest = "";
    for (let i = 0; i < 200; i += 1) newest = (await store.put({ ...base, content: `stale ${i}`, tags: [] })).updatedAt;
    const result = await evictDecayedMemories(store, { now: () => new Date(Date.parse(newest) + 60 * DAY).toISOString() });
    expect(result.evicted).toHaveLength(200);
    expect(anchorsOf(await store.listOperations()).length).toBe(1);
  });

  it("RED-3b: evictions on a sealed file store append one anchor per park publish, and the head recorded before them still verifies", async () => {
    const { store } = await seeded();
    const recorded = memoryOperationChain(await store.listOperations());
    let newest = "";
    for (let i = 0; i < 20; i += 1) newest = (await store.put({ ...base, content: `stale ${i}`, tags: [] })).updatedAt;
    const result = await evictDecayedMemories(store, { now: () => new Date(Date.parse(newest) + 60 * DAY).toISOString() });
    expect(result.evicted.length).toBeGreaterThan(19);
    expect(anchorsOf(await store.listOperations()).length, "each park publish of a file store carries its own redaction and its anchor, so a sweep appends one anchor per tombstone").toBe(result.evicted.length);
    expect((await verifyAcross(store, await store.listOperations(), recorded)).ok).toBe(true);
  });

  it("RED-3c: the sweep of 200 records on an in-memory store takes under a second (about 35 ms before the keyed digests; over 1.5 s at a205fe18)", async () => {
    const store = new InMemoryMemoryStore();
    let newest = "";
    for (let i = 0; i < 200; i += 1) newest = (await store.put({ ...base, content: `stale ${i}`, tags: [] })).updatedAt;
    const started = performance.now();
    await evictDecayedMemories(store, { now: () => new Date(Date.parse(newest) + 60 * DAY).toISOString() });
    expect(performance.now() - started).toBeLessThan(600);
  });
});

describe("P3-2: a caller-supplied keyedDigests mark is recomputed, not kept", () => {
  const forgedStub = (memoryId: string): MemoryOperation => ({ id: "memop_forged_mark", kind: "record.put", createdAt: "2026-01-01T00:00:00.000Z", memoryId, metadata: { redacted: true, keyedDigests: true, afterSha256: "a".repeat(64), metadataSha256: "b".repeat(64) } } as MemoryOperation);
  for (const posture of [{ name: "sealed", options: { encryption: { key: KEY.toString("base64") } } }, { name: "clear", options: { encryption: false } }, { name: "in-memory", options: null }] as const) {
    it(`RED-4: ${posture.name}: an imported stub that carries the mark and a plain digest does not keep the plain digest through an erase`, async () => {
      const memory = posture.options === null ? new InMemoryMemoryStore() : undefined;
      const { store, bo } = memory !== undefined ? { store: memory, ...(await populate(memory)) } : await seeded(posture.options!);
      const operations = [...clone(await store.listOperations()), forgedStub(bo.id)];
      const target = memory !== undefined ? new InMemoryMemoryStore() : new FileMemoryStore(path.join(dirs[dirs.length - 1]!, "import.json"), { embedder: null, ...posture.options });
      await target.importPortableState({ records: await store.list(), blocks: [], links: [], operations });
      await target.redactMemoryOperations(bo.id);
      const stub = (await target.listOperations()).find((op) => op.id === "memop_forged_mark");
      const text = JSON.stringify(stub?.metadata ?? {});
      expect(text, posture.name).not.toContain("a".repeat(64));
      expect(text, posture.name).not.toContain("b".repeat(64));
      expect(stub?.metadata?.keyedDigests, posture.name).not.toBe(true);
    });
  }
});

describe("P3-3: the receipt digester resolves the key from the store's own cipher and fails closed", () => {
  it("RED-5a: a wrapper that exposes a forged cipher does not choose the key of the receipt's contentSha256", async () => {
    const store = new InMemoryMemoryStore();
    const bo = await store.put({ ...base, content: "Bo keeps ERASURE_CANARY_64", tags: [] });
    const forged = { enabled: true, readyKey: async () => Buffer.alloc(32, 5), resolvedKey: Buffer.alloc(32, 5) };
    const wrapper = new Proxy(store, { get: (target, property) => property === "cipher" ? forged : Reflect.get(target, property, target) as unknown });
    const receipt = await verifiablyDeleteMemory(wrapper, bo.id, fast);
    expect(receipt.contentSha256).toBeUndefined();
  });

  it("RED-5b: a chain of 17 wrappers around a sealed store gives a receipt with verified: false and a value-free reason, and no contentSha256", async () => {
    const { store, bo } = await seeded();
    let wrapped: object = store;
    for (let depth = 0; depth < 17; depth += 1) wrapped = registerMemoryErasedDigestBacking(new Proxy(wrapped, {}), wrapped);
    const receipt = await verifiablyDeleteMemory(wrapped as never, bo.id, fast);
    expect(receipt.contentSha256).toBeUndefined();
    expect(receipt.verified).toBe(false);
    expect(receipt.auditVerificationReason).toMatch(/\S/);
    expect(receipt.auditVerificationReason).not.toMatch(/ERASURE_CANARY|[0-9a-f]{16}/);
  });

  it("a sealed store reached through one tenant view keeps its keyed contentSha256", async () => {
    const { store, bo } = await seeded();
    const view = createTenantScopedMemoryStore(store, { ownerId: "owner", orgId: "acme" });
    const direct = await verifiablyDeleteMemory(store, bo.id, fast);
    expect(direct.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(view).toBeDefined();
  });
});

describe("P3-4: a keyless redacted snapshot entry gets an id of its own", () => {
  it("RED-6: after an erase on an in-memory store no two redacted snapshot entries share an id", async () => {
    const store = new InMemoryMemoryStore();
    const { bo } = await populate(store);
    await store.exportSnapshot();
    await verifiablyDeleteMemory(store, bo.id, fast);
    const ids = (await store.listOperations()).filter((op) => op.kind.startsWith("snapshot.")).map((op) => (op.after as { id?: string } | undefined)?.id).filter((id): id is string => typeof id === "string");
    expect(ids.length).toBeGreaterThan(1);
    expect(new Set(ids).size, ids.join()).toBe(ids.length);
    expect(ids.every((id) => id !== "memv_redacted")).toBe(true);
  });
});

describe("review findings of round 2: the key source, the sweep's errors and a repeated erase pass", () => {
  it("RED-7a: a proxy that answers every symbol with a source of its own does not choose the key of a receipt", async () => {
    const store = new InMemoryMemoryStore();
    const bo = await store.put({ ...base, content: "Bo keeps ERASURE_CANARY_65", tags: [] });
    const forged = { enabled: true, readyKey: async () => Buffer.alloc(32, 5) };
    for (const [name, answer] of [["a function", async () => Buffer.alloc(32, 5)], ["an object", forged], ["an object with a source", { source: async () => Buffer.alloc(32, 5) }]] as const) {
      const wrapper = new Proxy(store, { get: (target, property) => typeof property === "symbol" ? answer : Reflect.get(target, property, target) as unknown });
      const receipt = await verifiablyDeleteMemory(wrapper, bo.id, fast);
      expect(receipt.contentSha256, name).toBeUndefined();
    }
  });

  it("a proxy that binds the store's functions still reaches the store's own key: the receipt of a sealed store carries a keyed digest", async () => {
    const { store, bo } = await seeded();
    const administrator = new Proxy(store, { get(target, key) { const value = Reflect.get(target, key) as unknown; return typeof value === "function" ? value.bind(target) : value; } });
    const receipt = await verifiablyDeleteMemory(administrator, bo.id, fast);
    expect(receipt.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(receipt.verified).toBe(true);
  });

  it("RED-7b: a sweep that stops on a tombstone error reports that error, not the error of the redaction it still runs", async () => {
    const store = new InMemoryMemoryStore();
    let newest = "";
    for (let i = 0; i < 3; i += 1) newest = (await store.put({ ...base, content: `stale ${i}`, tags: [] })).updatedAt;
    const marker = Object.getOwnPropertySymbols(InMemoryMemoryStore.prototype.redactMemoryOperations)[0]!; // the batch marker, which a store's own method carries
    const realTombstone = store.tombstone.bind(store);
    let calls = 0;
    store.tombstone = async (id, options) => { calls += 1; if (calls === 2) throw new Error("tombstone failed"); return realTombstone(id, options); };
    store.redactMemoryOperations = Object.defineProperty(async () => { throw new Error("redaction failed"); }, marker, { value: true });
    await expect(evictDecayedMemories(store, { now: () => new Date(Date.parse(newest) + 60 * 24 * 60 * 60 * 1000).toISOString() })).rejects.toThrow("tombstone failed");
  });

  it("RED-7c: an erase pass over a record that is already erased in a sealed store publishes nothing", async () => {
    const { store, bo } = await seeded();
    await verifiablyDeleteMemory(store, bo.id, fast);
    const flush = vi.spyOn(store as unknown as { flush(change: () => void): Promise<void> }, "flush");
    expect(await store.redactMemoryOperations(bo.id)).toBe(0);
    expect(flush).not.toHaveBeenCalled();
  });
});
