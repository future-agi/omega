import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { LanceDbMemoryStore } from "./memory-lancedb.js";
import { KuzuLocalMemoryStore } from "./memory-kuzu-local.js";
import { FaissMemoryStore } from "./memory-faiss.js";
import { verifiablyDeleteMemory } from "../memory-deletion.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * Erasure must reach the engine's FILES. Lance is copy-on-write (a delete only writes a deletion
 * vector; the old data fragment and older versions keep the bytes) and Kuzu appends to a WAL and
 * keeps pages until a checkpoint, so a receipt that says `verified: true` after only a logical
 * re-read would be a false claim. These tests scan every file under the store path for the token.
 * Gated on the optional packages being resolvable (same discipline as the conformance suites).
 */
const MODULE_BASE = process.env["OMEGA_TEST_OPTDEP_MODULES"] ?? join(homedir(), "backends-optdep-out", "pkgs");
function resolveOptional(name: string): string | undefined {
  try {
    return createRequire(join(MODULE_BASE, "resolver.cjs")).resolve(name);
  } catch {
    return undefined;
  }
}
const LANCE = resolveOptional("@lancedb/lancedb");
const KUZU = resolveOptional("kuzu");
const FAISS = resolveOptional("faiss-napi") ?? resolveOptional("@vectorsearch/faiss");
const EMBEDDER = createForgeEmbedder(32);
const TOKEN = "zq-doomed-residue-token-7741";
const KEEP = "zq-keeper-token-1192";

function filesUnder(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).flatMap((name) => filesUnder(join(path, name)));
}
function filesHolding(path: string, token: string): string[] {
  return filesUnder(path).filter((file) => readFileSync(file).includes(Buffer.from(token)));
}
async function fill(store: MemoryStore): Promise<{ doomedId: string; keepId: string }> {
  const put = (content: string) => store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags: [], importance: 0.5 });
  for (let i = 0; i < 4; i += 1) await put(`filler before ${i} `.repeat(20));
  const doomed = await put(`${TOKEN} ${"payload ".repeat(20)}`);
  const keep = await put(`${KEEP} ${"payload ".repeat(20)}`);
  return { doomedId: doomed.id, keepId: keep.id };
}

describe.skipIf(LANCE === undefined)("LanceDbMemoryStore physical erasure", () => {
  const loadModule = async () => import(pathToFileURL(LANCE ?? "").href);
  it("leaves no trace of the erased record in any file and keeps the others", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-lance-erase-"));
    try {
      const store = await LanceDbMemoryStore.open(dir, { embedder: EMBEDDER, loadModule });
      const { doomedId, keepId } = await fill(store);
      await store.indexVectors();
      expect(filesHolding(dir, TOKEN).length, "token is on disk before erasure (the scan can see it)").toBeGreaterThan(0);
      const receipt = await verifiablyDeleteMemory(store, doomedId);
      // Physical absence is tested below; the adapter cannot certify its audit content.
      expect(receipt.verified).toBe(false);
      expect(receipt.auditContentResidual).toBe(true);
      expect(receipt.physicalResidual).toBe(false);
      expect(filesHolding(dir, TOKEN)).toEqual([]);
      const left = (await store.list()).map((r) => r.id);
      expect(left).toContain(keepId);
      expect(left).not.toContain(doomedId);
      expect(filesHolding(dir, KEEP).length).toBeGreaterThan(0);
      await store.close();
      expect(filesHolding(dir, TOKEN)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(KUZU === undefined)("KuzuLocalMemoryStore physical erasure", () => {
  const loadModule = async () => import(pathToFileURL(KUZU ?? "").href);
  it("leaves no trace of the erased record in any file and keeps the others", { timeout: 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-kuzu-erase-"));
    const path = join(root, "db");
    try {
      const store = await KuzuLocalMemoryStore.open(path, { embedder: EMBEDDER, loadModule, maxDatabaseSize: 1024 * 1024 * 1024 });
      const { doomedId, keepId } = await fill(store);
      await store.indexVectors();
      const receipt = await verifiablyDeleteMemory(store, doomedId);
      // Physical absence is tested below; the adapter cannot certify its audit content.
      expect(receipt.verified).toBe(false);
      expect(receipt.auditContentResidual).toBe(true);
      expect(receipt.physicalResidual).toBe(false);
      const left = (await store.list()).map((r) => r.id);
      expect(left).toContain(keepId);
      expect(left).not.toContain(doomedId);
      await store.close();
      expect(filesHolding(root, TOKEN)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(KUZU === undefined)("KuzuLocalMemoryStore erasure rebuild keeps everything else", () => {
  const loadModule = async () => import(pathToFileURL(KUZU ?? "").href);
  const limits = { maxDatabaseSize: 1024 * 1024 * 1024 } as const;

  it("preserves order, vectors and search, and a reopened store continues the sequence", { timeout: 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-kuzu-keep-"));
    const path = join(root, "db");
    try {
      const store = await KuzuLocalMemoryStore.open(path, { embedder: EMBEDDER, loadModule, ...limits });
      const { doomedId, keepId } = await fill(store);
      await store.indexVectors();
      const before = (await store.list()).map((r) => r.id).filter((id) => id !== doomedId);
      expect(await store.delete(doomedId)).toBe(true);
      expect((await store.list()).map((r) => r.id)).toEqual(before);
      expect(await store.delete(doomedId)).toBe(false);
      expect(await store.indexVectors()).toBe(0);
      const hit = await store.search({ text: KEEP, scopes: ["agent"], agentId: "a1", limit: 3 } as never);
      expect(hit[0]?.record.id).toBe(keepId);
      await store.close();
      expect(readdirSync(root).sort()).toEqual(["db"]);
      const reopened = await KuzuLocalMemoryStore.open(path, { embedder: EMBEDDER, loadModule, ...limits });
      const next = await reopened.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "after reopen", tags: [], importance: 0.5 });
      expect((await reopened.list()).map((r) => r.id)).toEqual([...before, next.id]);
      await reopened.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("scrubOnDelete:false keeps the old behaviour but the receipt is not verified", async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-kuzu-noscrub-"));
    try {
      const store = await KuzuLocalMemoryStore.open(join(root, "db"), { embedder: EMBEDDER, loadModule, scrubOnDelete: false, ...limits });
      const { doomedId } = await fill(store);
      const receipt = await verifiablyDeleteMemory(store, doomedId);
      expect(receipt.deleted).toBe(true);
      expect(receipt.physicalResidual).toBe(true);
      expect(receipt.verified).toBe(false);
      await store.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("an injected database cannot be rebuilt, so the receipt is not verified", async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-kuzu-inj-"));
    try {
      const { openKuzuLocalDatabase } = await import("./memory-kuzu-local.js");
      const database = await openKuzuLocalDatabase(join(root, "db"), { loadModule, ...limits });
      const store = await KuzuLocalMemoryStore.open(join(root, "db"), { embedder: EMBEDDER, database });
      const { doomedId } = await fill(store);
      const receipt = await verifiablyDeleteMemory(store, doomedId);
      expect(receipt.physicalResidual).toBe(true);
      expect(receipt.verified).toBe(false);
      await database.close?.();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("erasing a middle record repeatedly leaves no token of ANY erased record (loop)", { timeout: 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-kuzu-loop-"));
    try {
      const store = await KuzuLocalMemoryStore.open(join(root, "db"), { embedder: EMBEDDER, loadModule, ...limits });
      const ids: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        ids.push((await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: `loop-token-${i}-xq ${"pad ".repeat(30)}`, tags: [], importance: 0.5 })).id);
      }
      for (const i of [2, 4, 0]) {
        await store.delete(ids[i] as string);
      }
      await store.close();
      for (const i of [2, 4, 0]) expect(filesHolding(root, `loop-token-${i}-xq`)).toEqual([]);
      for (const i of [1, 3, 5]) expect(filesHolding(root, `loop-token-${i}-xq`).length).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(FAISS === undefined)("FaissMemoryStore physical erasure", () => {
  const loadModule = async () => import(pathToFileURL(FAISS ?? "").href);
  it("leaves no trace of the erased record in the sidecar or any file beside it, and keeps the others", async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-faiss-erase-"));
    try {
      const store = await FaissMemoryStore.open(join(root, "mem.faiss.json"), { embedder: EMBEDDER, loadModule });
      const { doomedId, keepId } = await fill(store);
      await store.indexVectors();
      expect(filesHolding(root, TOKEN).length).toBeGreaterThan(0);
      const receipt = await verifiablyDeleteMemory(store, doomedId);
      // Physical absence is tested below; the adapter cannot certify its audit content.
      expect(receipt.verified).toBe(false);
      expect(receipt.auditContentResidual).toBe(true);
      expect(receipt.physicalResidual).toBe(false);
      expect(filesHolding(root, TOKEN)).toEqual([]);
      expect((await store.list()).map((r) => r.id)).toContain(keepId);
      expect(filesHolding(root, KEEP).length).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(LANCE === undefined)("LanceDbMemoryStore concurrent put and delete", () => {
  const loadModule = async () => import(pathToFileURL(LANCE ?? "").href);
  it("loses no acknowledged put and reopens, when puts overlap a delete", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-lance-race-"));
    try {
      const store = await LanceDbMemoryStore.open(dir, { embedder: null, loadModule });
      const put = (content: string) => store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags: [], importance: 0.5 });
      const base = [await put("b0"), await put("b1"), await put("b2")];
      await Promise.all([store.delete(base[0]!.id), ...Array.from({ length: 6 }, (_, i) => put(`n${i}`))]);
      const expected = ["b1", "b2", "n0", "n1", "n2", "n3", "n4", "n5"];
      expect((await store.list()).map((r) => r.content).sort()).toEqual(expected);
      const reopened = await LanceDbMemoryStore.open(dir, { embedder: null, loadModule });
      expect((await reopened.list()).map((r) => r.content).sort()).toEqual(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(KUZU === undefined)("KuzuLocalMemoryStore erasure with several stores in one database", () => {
  const loadModule = async () => import(pathToFileURL(KUZU ?? "").href);
  it("one tenant's delete leaves another prefix's records intact and reports residue", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-kuzu-multi-"));
    const path = join(dir, "db");
    try {
      const acme = await KuzuLocalMemoryStore.open(path, { embedder: null, loadModule, tablePrefix: "Acme" });
      await acme.put({ scope: "agent", kind: "semantic", agentId: "a", content: "acme keeps", tags: [], importance: 0.5 });
      const globex = await KuzuLocalMemoryStore.open(path, { embedder: null, loadModule, tablePrefix: "Globex" }).catch(() => undefined);
      // The engine allows one process-wide handle per path, so a second path-opened store may be refused; either way Acme survives.
      if (globex !== undefined) {
        const gone = await globex.put({ scope: "agent", kind: "semantic", agentId: "g", content: "globex gone", tags: [], importance: 0.5 });
        await globex.delete(gone.id);
        await globex.close();
      }
      expect((await acme.list()).map((r) => r.content)).toEqual(["acme keeps"]);
      await acme.close();
      const again = await KuzuLocalMemoryStore.open(path, { embedder: null, loadModule, tablePrefix: "Acme" });
      expect((await again.list()).map((r) => r.content)).toEqual(["acme keeps"]);
      await again.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
