/**
 * R3 durability line, P3: C2-F5 (a moved-aside file that holds only the erased text or tag, and appears after the erase, is a residual: closed by the
 * receipt's scan, proved here) and S3-F4 (an erase beside damaged entries keeps them and publishes no `damaged_sidecar_removed` entry; the operator clear removes them).
 * C2-F4 (a file replaced under the same size and mtime stays byte-identical across a locked open), S1-F1 (the locked open scrubs the read log of an erased id with no live record).
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { appendFile, mkdtemp, readFile, readdir, rename, rm, utimes, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, clearDamagedSidecars } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_95";
const BO = "Bo keeps the spare key ERASURE_CANARY_96";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

async function fresh() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r3-p3-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { dir, sidecar: `${file}.tombstones.json`, open: () => new FileMemoryStore(file, { embedder: null, encryption: false } as never) };
}
const removedEntries = async (store: InstanceType<typeof FileMemoryStore>) => (await store.listOperations()).filter((operation) => operation.metadata?.op === "damaged_sidecar_removed");

describe("R3-C2-F5: a file moved aside with only the erased text or tag, after the erase, is a residual", () => {
  for (const [name, body] of [["her text", `{"tombstones": [{"record": {"content": "${ANA}"`], ["her tag", `{"tombstones": [{"record": {"tags": ["Ana-garden"]`]] as const) {
    it(`a file that appears between the erase and the receipt and holds only ${name} is not verified`, async () => {
      const at = await fresh();
      const store = at.open();
      const ana = await store.put({ ...base, content: ANA, tags: ["Ana-garden"] });
      const redact = store.redactMemoryOperations.bind(store);
      (store as unknown as { redactMemoryOperations: unknown }).redactMemoryOperations = async (id: string, options?: object) => {
        const count = await redact(id, options);
        await writeFile(`${at.sidecar}.damaged-aaaaaaaaaaaaaaaa`, body, { mode: 0o600 });
        return count;
      };
      const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
      expect(receipt.deleted).toBe(true);
      expect(receipt.verified).toBe(false);
      expect(receipt.physicalResidual).toBe(true);
    });
  }
});

describe("R3-S3-F4: an erase over damaged entries of an earlier erased id and of her own text keeps both and writes no removal entry", () => {
  it("an erase beside a file of an earlier erased id and a file of her own text keeps both byte-identical, reports the residual, and a later erase verifies after the operator clear", async () => {
    const at = await fresh();
    const store = at.open();
    const bo = await store.put({ ...base, content: BO, tags: [] });
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    expect(await store.delete(bo.id, { redactContent: true })).toBe(true);
    const boBody = `{"id": "${bo.id}"`;
    const anaBody = `{"content": "${ANA}"`;
    await writeFile(`${at.sidecar}.damaged-1111111111111111`, boBody, { mode: 0o600 });
    await writeFile(`${at.sidecar}.damaged-2222222222222222`, anaBody, { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expect(receipt.deleted, "the erase is not blocked").toBe(true);
    expect(await at.open().get(ana.id), "the live record is erased").toBeUndefined();
    expect((await readdir(at.dir)).filter((name) => name.includes(".damaged-")).sort()).toEqual(["memory.json.tombstones.json.damaged-1111111111111111", "memory.json.tombstones.json.damaged-2222222222222222"]);
    expect(await readFile(`${at.sidecar}.damaged-1111111111111111`, "utf8")).toBe(boBody);
    expect(await readFile(`${at.sidecar}.damaged-2222222222222222`, "utf8")).toBe(anaBody);
    expect(await removedEntries(at.open()), "no damaged_sidecar_removed entry").toEqual([]);
    expect(receipt.verified).toBe(false);
    expect(receipt.physicalResidual).toBe(true);
    expect((receipt as { physicalResidualReason?: unknown }).physicalResidualReason).toBe("damaged_sidecar_present");
    const json = JSON.stringify(receipt);
    expect(json).not.toContain("ERASURE_CANARY");
    expect(json).not.toContain(".damaged-");
    expect(json).not.toContain(at.dir);
    // The operator clear removes both entries; a later erase of another record verifies.
    const cleared = await clearDamagedSidecars(at.open(), { actorKind: "operator" });
    expect(cleared).toEqual({ count: 2, cleared: 2 });
    expect((await readdir(at.dir)).filter((name) => name.includes(".damaged-"))).toEqual([]);
    const cy = await at.open().put({ ...base, content: "Cy files the quarterly notes ERASURE_CANARY_97", tags: [] });
    const later = await verifiablyDeleteMemory(at.open(), cy.id, FAST);
    expect(later.verified).toBe(true);
    expect(later.physicalResidual).toBeFalsy();
  });
});

describe("R3-C2-F4: the locked open keeps a file that was replaced under the same size and mtime", () => {
  it("a replaced file of the same size and mtime that holds an erased id stays byte-identical across the next locked open of the same store object", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    expect(await store.delete(ana.id, { redactContent: true })).toBe(true);
    const file = `${at.sidecar}.damaged-3333333333333333`;
    const fixed = new Date("2026-01-01T00:00:00.000Z");
    await writeFile(file, `{"id": "${"z".repeat(ana.id.length)}"`, { mode: 0o600 });
    await utimes(file, fixed, fixed); // a whole-second mtime both files carry exactly
    await store.listTombstones();
    expect((await readdir(at.dir)).filter((name) => name.includes(".damaged-"))).toHaveLength(1);
    const before = await stat(file);
    const swapped = `{"id": "${ana.id}"`;
    await writeFile(`${file}.swap`, swapped, { mode: 0o600 }); // same size, a new inode
    await utimes(`${file}.swap`, fixed, fixed);
    await rename(`${file}.swap`, file); // the rename keeps the swap's mtime; the change time and the inode differ
    expect((await stat(file)).size).toBe(before.size);
    await store.listTombstones();
    await at.open().listTombstones();
    expect((await readdir(at.dir)).filter((name) => name.includes(".damaged-"))).toEqual(["memory.json.tombstones.json.damaged-3333333333333333"]);
    expect(await readFile(file, "utf8"), "the swapped file is byte-identical").toBe(swapped);
    expect(await removedEntries(at.open()), "no damaged_sidecar_removed entry").toEqual([]);
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expect(receipt.verified).toBe(false);
    expect(receipt.physicalResidual).toBe(true);
    expect((receipt as { physicalResidualReason?: unknown }).physicalResidualReason).toBe("damaged_sidecar_present");
  });
});

describe("R3-S1-F1: the locked open scrubs the read log of an erased id that holds no live record", () => {
  it("an id left in the read log by an erase that died before its scrub is removed by the next locked open", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    await store.get(ana.id);
    expect(await store.delete(ana.id, { redactContent: true })).toBe(true);
    const reads = `${at.sidecar.replace(".tombstones.json", "")}.reads.jsonl`;
    await appendFile(reads, `${JSON.stringify({ at: new Date().toISOString(), kind: "get", ids: [ana.id] })}\n`); // the state a kill between the publish and the scrub leaves
    expect(await readFile(reads, "utf8")).toContain(ana.id);
    await at.open().listTombstones();
    expect(await readFile(reads, "utf8")).not.toContain(ana.id);
  });
});
