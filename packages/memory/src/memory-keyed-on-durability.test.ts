/**
 * Integration of the keyed erased-digest line (fi-security ruling e4aa7fad) with the redaction-durability line.
 *
 * The durability line redacts a parked or erased record's operation-log entries in the SAME publish as the park or the erase (a tombstone's
 * flush wrapper, a locked open's scrub, a deferred repair). The keyed line swaps the digests such a redaction keeps for HMAC-SHA256 values
 * under a per-field subkey of the store's data key, and keeps NO digest in a store with no data key, because a plain hash of erased content
 * confirms a guess of it. Every same-publish redaction must therefore go through the keyed digester, and the re-anchor a durability publish
 * appends must be the keyed sealed-pair form.
 *
 * - K-D1: a tombstone + park publish on a sealed FileMemoryStore, then an erase: no file, view or export holds a plain sha256, sha1 or md5
 *   of the record, of its fields or of its canonical JSON.
 * - K-D2: the same on an `encryption: false` store: the redacted entries hold no digest field at all.
 * - K-D3: a real SIGKILL right after the park publish: after a reopen and its locked step, no plain digest anywhere, and the chain verifies keyed.
 * - K-D4: a head recorded before a durability-triggered rewrite verifies keyed; a key holder's forged, re-MACed anchor does not.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, memoryChainReanchorVerifier, memoryOperationChain, verifyMemoryOperationChain, type MemoryOperation, type MemoryOperationChain } from "./index.js";
import { memoryRecordToJson } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { canonicalMemoryJson } from "./stores/memory-store-guards.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const KEY = Buffer.alloc(32, 7);
const SEALED = { encryption: { key: KEY.toString("base64") } };
const CLEAR = { encryption: false } as const;
const CONTENT = "Bo keeps the boathouse key ERASURE_CANARY_71";
const TAG = "tag-ERASURE_CANARY_72";
const ACTOR = { agentId: "agent-ERASURE_CANARY_73", userId: "user-ERASURE_CANARY_74", metadata: { note: "ERASURE_CANARY_75" } };
const base = { kind: "semantic" as const, scope: "workspace" as const, workspaceId: "w", importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const fast = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const anchorsOf = (operations: readonly MemoryOperation[]): MemoryOperation[] => operations.filter((op) => op.metadata?.op === "chain_reanchor");
const verifyAcross = async (store: object, operations: readonly MemoryOperation[], chain: MemoryOperationChain) =>
  verifyMemoryOperationChain(operations, chain, { prefix: true, reanchor: await memoryChainReanchorVerifier(store) });

/** Ana, Bo and Cy live, with a snapshot entry that carries them whole; `recorded` is the chain head before anything is parked. */
async function seeded(options: object) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-keyed-on-durability-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const open = () => new FileMemoryStore(file, { embedder: null, ...options });
  const store = open();
  const ana = await store.put({ ...base, content: "Ana waters the ferns", tags: ["Ana"] }, { actor: { agentId: "agent-ana" } });
  const bo = await store.put({ ...base, content: CONTENT, tags: [TAG, "Bo"] }, { actor: ACTOR });
  const cy = await store.put({ ...base, content: "Cy mends the net", tags: ["Cy"] }, { actor: { agentId: "agent-cy" } });
  await store.snapshot({ label: "before" });
  const before = clone(await store.listOperations());
  return { dir, file, open, store, ana, bo, cy, before, recorded: memoryOperationChain(before) };
}

/** What an attacker who holds a copy of the log would hash: every nested value that names Bo (canonical JSON and each string), and Bo's record. */
function guesses(before: readonly MemoryOperation[], bo: object & { id: string }): Map<string, string> {
  const texts = new Set<string>([ACTOR.agentId, ACTOR.userId, CONTENT, bo.id, TAG, canonicalMemoryJson(ACTOR.metadata as never), canonicalMemoryJson(memoryRecordToJson(bo as never))]);
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== "object") { if (typeof value === "string") texts.add(value); return; }
    const text = JSON.stringify(value);
    if (text.includes("ERASURE_CANARY") || text.includes(bo.id)) texts.add(canonicalMemoryJson(value as never));
    for (const child of Object.values(value)) visit(child);
  };
  for (const op of before) visit(op);
  const map = new Map<string, string>();
  for (const text of texts) for (const algorithm of ["sha256", "sha1", "md5"]) map.set(createHash(algorithm).update(text, "utf8").digest("hex"), `${algorithm}(${text.slice(0, 40)})`);
  return map;
}
const hexTokens = (text: string): string[] => text.match(/(?<![0-9a-f])[0-9a-f]{32,64}(?![0-9a-f])/g) ?? [];

/** Where a plain hash of Bo is still held, read from a fresh view: the log, an export, the decrypted document and every raw file of the store directory. */
async function plainHashes(at: { dir: string; open: () => FileMemoryStore }, hashes: ReadonlyMap<string, string>): Promise<string[]> {
  const view = at.open();
  const where: [string, string][] = [
    ["listOperations", JSON.stringify(await view.listOperations())],
    ["exportSnapshot", JSON.stringify(await view.exportSnapshot())],
    ["document", JSON.stringify(await (view as unknown as { readDocumentJson(): Promise<unknown> }).readDocumentJson())]
  ];
  for (const name of await readdir(at.dir)) where.push([`file:${name}`, await readFile(path.join(at.dir, name), "utf8").catch(() => "")]);
  const held: string[] = [];
  for (const [label, text] of where) for (const token of hexTokens(text)) { const found = hashes.get(token); if (found !== undefined) held.push(`${label}: ${found}`); }
  return [...new Set(held)];
}

/** Every digest-valued field (a `*Sha256`, a `fingerprint`, the keyed mark) of the redacted log entries that name `memoryId`, and of Bo's copy inside a snapshot entry. */
function digestFields(operations: readonly MemoryOperation[], memoryId: string): string[] {
  const found: string[] = [];
  const visit = (value: unknown, where: string): void => {
    if (value === null || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (/sha256$|^fingerprint$|^keyedDigests$/i.test(key) && typeof child !== "object") found.push(`${where}.${key}`);
      visit(child, `${where}.${key}`);
    }
  };
  const copies = (value: unknown, where: string): void => {
    if (value === null || typeof value !== "object") return;
    if ((value as { id?: unknown }).id === memoryId) visit(value, where);
    else for (const [key, child] of Object.entries(value)) copies(child, `${where}.${key}`);
  };
  for (const op of operations) {
    if (op.memoryId === memoryId && op.metadata?.redacted === true) visit(op, op.kind);
    if (op.kind.startsWith("snapshot.")) copies(op, `${op.kind}`);
  }
  return found;
}

for (const posture of [{ name: "sealed", options: SEALED }, { name: "clear", options: CLEAR }] as const) {
  describe(`K-D1/K-D2: a tombstone + park publish on a ${posture.name} FileMemoryStore keeps no plain digest of the parked record`, () => {
    it(`${posture.name === "sealed" ? "K-D1" : "K-D2"}-park: right after the park publish (no later locked step), then after the erase`, async () => {
      const at = await seeded(posture.options);
      const hashes = guesses(at.before, at.bo);
      expect(hashes.size).toBeGreaterThan(10);
      await at.store.tombstone(at.bo.id, { reason: "decay-eviction" });
      expect(await plainHashes(at, hashes), "after the park publish").toEqual([]);
      const operations = await at.open().listOperations();
      expect(operations.some((op) => op.metadata?.redacted === true), "the park publish redacted Bo's entries").toBe(true);
      if (posture.name === "clear") expect(digestFields(operations, at.bo.id), "an unkeyed store keeps no content-derived value").toEqual([]);
      else for (const op of operations) if (op.metadata?.redacted === true && Object.keys(op.metadata).some((key) => /sha256$/i.test(key))) expect(op.metadata.keyedDigests, `${op.kind} keeps keyed digests only`).toMatch(/^[0-9a-f]{64}$/);
      // then the erase of the parked record (the erased id wins over the parked copy)
      expect(await verifiablyDeleteMemory(at.open(), at.bo.id, fast)).toMatchObject({ verified: true });
      expect(await plainHashes(at, hashes), "after the erase").toEqual([]);
      const later = await at.open().listOperations();
      if (posture.name === "clear") expect(digestFields(later, at.bo.id), "after the erase").toEqual([]);
    });
  });
}

describe("K-D5: an erase listed but never redacted (the caller died) is scrubbed by the next locked open with the keyed digester", () => {
  for (const posture of [{ name: "sealed", options: SEALED }, { name: "clear", options: CLEAR }] as const) {
    it(`K-D5: ${posture.name}: the plain digests a plain redactContent delete wrote are swapped (keyed) or dropped (no key) by the locked open`, async () => {
      const at = await seeded(posture.options);
      const hashes = guesses(at.before, at.bo);
      await at.store.delete(at.bo.id, { redactContent: true } as never); // the erased list is published; the caller dies before its redaction
      const reopened = at.open();
      await reopened.listTombstones(); // a locked open: its scrub redacts what still names the erased id
      expect(await plainHashes(at, hashes)).toEqual([]);
      const operations = clone(await at.open().listOperations());
      if (posture.name === "clear") expect(digestFields(operations, at.bo.id)).toEqual([]);
      else {
        expect(operations.find((op) => op.kind === "record.delete" && op.memoryId === at.bo.id)?.metadata).toMatchObject({ redacted: true, keyedDigests: expect.stringMatching(/^[0-9a-f]{64}$/) });
        expect(await verifyAcross(at.open(), operations, at.recorded)).toMatchObject({ ok: true, reanchor: "keyed" });
      }
    });
  }
});

/** Bundle the current source of the stores for a child process, so the child does not run a stale `dist`. */
function bundle(dir: string, entry: "stores/memory.ts"): string {
  const outfile = path.join(dir, entry.replace(/[/.]/g, "-") + ".mjs");
  const viteRequire = createRequire(createRequire(import.meta.url).resolve("vite"));
  const { buildSync } = viteRequire("esbuild") as typeof import("esbuild");
  buildSync({ entryPoints: [path.join(process.cwd(), "src", entry)], outfile, bundle: true, platform: "node", format: "esm", logLevel: "silent", packages: "external" });
  return pathToFileURL(outfile).href;
}

describe("K-D3: a real SIGKILL right after the durability publish", () => {
  it("K-D3: after a reopen and its locked step, no plain digest anywhere, and the pre-park head verifies keyed through the sealed pairs", { timeout: 120_000 }, async () => {
    const at = await seeded(SEALED);
    const hashes = guesses(at.before, at.bo);
    const bundleDir = await mkdtemp(path.join(tmpdir(), "omega-keyed-on-durability-bundle-"));
    dirs.push(bundleDir);
    const storesUrl = bundle(bundleDir, "stores/memory.ts");
    const script = `
      const { FileMemoryStore } = await import(${JSON.stringify(storesUrl)});
      const store = new FileMemoryStore(process.argv[1], { embedder: null, encryption: { key: ${JSON.stringify(KEY.toString("base64"))} } });
      await store.tombstone(${JSON.stringify(at.bo.id)}, { reason: "decay-eviction" }); // the park publish, with its same-publish redaction and its anchor
      process.kill(process.pid, "SIGKILL"); // before any later locked step
      console.log("not killed");
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, at.file], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (chunk) => { out += String(chunk); });
    child.stderr.on("data", (chunk) => { err += String(chunk); });
    const signal = await new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_code, killed) => resolve(killed)));
    expect(signal, `${out}${err}`).toBe("SIGKILL");
    const reopened = at.open();
    expect((await reopened.listTombstones()).map((entry) => entry.id), "the park landed").toContain(at.bo.id); // a locked open
    expect(await plainHashes(at, hashes)).toEqual([]);
    const operations = clone(await reopened.listOperations());
    const anchors = anchorsOf(operations);
    expect(anchors.length, "a publish that rewrites the log once carries one anchor").toBeGreaterThan(0);
    expect(anchors.length).toBeLessThanOrEqual(2);
    for (const anchor of anchors) {
      const metadata = anchor.metadata as Record<string, unknown>;
      expect(metadata.priorHead, "no pre-erase head in clear").toBeUndefined();
      expect((metadata.pairs as { sealed?: string }[]).every((pair) => typeof pair.sealed === "string"), "every pair is sealed").toBe(true);
    }
    expect(await verifyAcross(reopened, operations, at.recorded)).toMatchObject({ ok: true, reanchor: "keyed" });
  });
});

/** The anchor MAC as a holder of the data key computes it. */
function remac(anchor: MemoryOperation, pairs: unknown): MemoryOperation {
  const metadata = anchor.metadata as Record<string, unknown>;
  const mac = createHmac("sha256", createHmac("sha256", KEY).update("omega.memory.chain-reanchor.v1", "utf8").digest())
    .update(JSON.stringify(["chain_reanchor/v2", metadata.reason, metadata.count, metadata.lastRewritten, metadata.priorHeadMac ?? null,
      (pairs as { at: number; old: string; new: string; sealed: string }[]).map((pair) => [pair.at, pair.old, pair.new, pair.sealed]), metadata.newHead, metadata.macKey, anchor.id, anchor.createdAt]), "utf8").digest("hex");
  return { ...anchor, metadata: { ...metadata, pairs, mac } } as MemoryOperation;
}

describe("K-D4: a head recorded before a durability-triggered rewrite", () => {
  it("K-D4a: verifies keyed after a park publish and after the erase; a tampered entry does not", async () => {
    const at = await seeded(SEALED);
    await at.store.tombstone(at.bo.id, { reason: "decay-eviction" });
    const parked = clone(await at.open().listOperations());
    expect(await verifyAcross(at.open(), parked, at.recorded)).toMatchObject({ ok: true, reanchor: "keyed" });
    await verifiablyDeleteMemory(at.open(), at.bo.id, fast);
    const erased = clone(await at.open().listOperations());
    expect(await verifyAcross(at.open(), erased, at.recorded)).toMatchObject({ ok: true, reanchor: "keyed" });
    const tampered = erased.map((op, index) => index === 0 ? { ...op, metadata: { ...op.metadata, afterSha256: "0".repeat(64) } } : op);
    expect((await verifyAcross(at.open(), tampered, at.recorded)).ok).toBe(false);
  });

  it("K-D4b: an `encryption: false` store reports the anchor unkeyed, not verified", async () => {
    const at = await seeded(CLEAR);
    await at.store.tombstone(at.bo.id, { reason: "decay-eviction" });
    const parked = clone(await at.open().listOperations());
    expect(await verifyAcross(at.open(), parked, at.recorded)).toMatchObject({ ok: false, reanchor: "unkeyed" });
    for (const anchor of anchorsOf(parked)) expect((anchor.metadata as Record<string, unknown>).priorHead, "no pre-erase head in clear").toBeUndefined();
  });

  const MATRIX: readonly [string, (pairs: { at: number; old: string; new: string; sealed: string }[]) => unknown][] = [
    ["a garbage old on the first pair", (pairs) => pairs.map((pair, index) => index === 0 ? { ...pair, old: "0".repeat(64) } : pair)],
    ["a garbage new on the first pair", (pairs) => pairs.map((pair, index) => index === 0 ? { ...pair, new: "3".repeat(64) } : pair)],
    ["a re-sealed blob (the sealed text flipped)", (pairs) => pairs.map((pair, index) => index === 0 ? { ...pair, sealed: `${pair.sealed.slice(0, 40)}${pair.sealed[40] === "A" ? "B" : "A"}${pair.sealed.slice(41)}` } : pair)]
  ];
  for (const [name, change] of MATRIX) {
    it(`K-D4c: ${name}, with the durability anchor re-MACed under the data key, does not verify`, async () => {
      const at = await seeded(SEALED);
      await at.store.tombstone(at.bo.id, { reason: "decay-eviction" });
      const operations = clone(await at.open().listOperations());
      expect((await verifyAcross(at.open(), operations, at.recorded)).ok, "the genuine log verifies").toBe(true);
      const anchors = anchorsOf(operations);
      const first = anchors.find((anchor) => ((anchor.metadata as { pairs?: unknown[] }).pairs ?? []).length > 0);
      expect(first, "an anchor with a pair").toBeDefined();
      const pairs = clone((first!.metadata as { pairs: { at: number; old: string; new: string; sealed: string }[] }).pairs);
      const forged = operations.map((op) => op.id === first!.id ? remac(first!, change(pairs)) : op);
      expect((await verifyAcross(at.open(), forged, at.recorded)).ok).toBe(false);
    });
  }
});
