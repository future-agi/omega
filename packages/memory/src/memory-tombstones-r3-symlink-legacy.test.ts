/**
 * R3 durability line, S2-1, as the R4 invariants read it: a store opened through its real document path finds a leftover file named from a symlink spelling of it
 * (`<alias>.tombstones.json`, a name an earlier release gave a sidecar) that does not parse, or that no log corroborates. A store resolves its root once, in the
 * constructor; a symlink at the document name is refused (StoreFileRefusedError, MEM_STORE_FILE_REFUSED) and the store is not opened through it, so the alias is only a
 * leftover name beside the document. A clear one that does not parse is quarantined to a damaged name, kept byte-identical (the store deletes no damaged
 * entry), and the receipt of `verifiablyDeleteMemory` is verified:false with the reason damaged_sidecar_present, value-free, for any id; the erase of the live
 * record still runs. One that parses and is not this document's is not adopted and not removed. An operator clears damaged entries with `clearDamagedSidecars`.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, clearDamagedSidecars } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { StoreFileRefusedError } from "./store-file-write.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_93";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

/** memory.json (real) and link.json (a file symlink to it, left over from an earlier release's spelling); the store is opened through the real path. */
async function aliased() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r3-symlink-"));
  dirs.push(dir);
  const real = path.join(dir, "memory.json"), alias = path.join(dir, "link.json");
  const seed = new FileMemoryStore(real, { embedder: null, encryption: false } as never);
  const ana = await seed.put({ ...base, content: ANA, tags: ["Ana"] });
  await symlink("memory.json", alias);
  return { dir, real, alias, ana, legacy: `${alias}.tombstones.json`, openStore: () => new FileMemoryStore(real, { embedder: null, encryption: false } as never) };
}
const DAMAGED = /\.tombstones\.json\.damaged-[0-9a-f]{16}$/;
const damagedEntries = async (dir: string): Promise<string[]> => (await readdir(dir)).filter((name) => DAMAGED.test(name)).sort();
const everyFileHolds = async (dir: string, needle: string): Promise<string[]> => {
  const held: string[] = [];
  for (const name of await readdir(dir)) if (name !== "memory.json" && (await readFile(path.join(dir, name)).catch(() => Buffer.alloc(0))).includes(needle)) held.push(name);
  return held;
};

describe("R3-S2-1: a legacy-named sidecar beside a store opened through its real path is not skipped in silence", () => {
  it("a clear legacy-named file that does not parse is quarantined and kept byte-identical: the erase runs, the receipt is verified:false, and an operator clear lets a later erase verify", async () => {
    const { dir, ana, legacy, openStore } = await aliased();
    const cut = `{"version": 1, "tombstones": [{"record": {"id": "${ana.id}", "content": "${ANA}", "tags": ["Ana"]`; // cut mid-document
    await writeFile(legacy, cut, { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(openStore(), ana.id, FAST);
    expect(receipt.deleted, "the erase itself ran").toBe(true);
    expect(await openStore().get(ana.id), "the live record is erased").toBeUndefined();
    expect(receipt.verified).toBe(false);
    expect(receipt.physicalResidual).toBe(true);
    expect((receipt as { physicalResidualReason?: unknown }).physicalResidualReason).toBe("damaged_sidecar_present");
    const json = JSON.stringify(receipt);
    for (const secret of [dir, "ERASURE_CANARY", "damaged-", "tombstones.json"]) expect(json, `the receipt holds no ${secret}`).not.toContain(secret);
    const kept = await damagedEntries(dir);
    expect(kept, "the moved-aside file stays").toHaveLength(1);
    expect(await readFile(path.join(dir, kept[0]!), "utf8"), "kept byte-identical").toBe(cut);
    expect((await openStore().listOperations()).filter((operation) => operation.metadata?.op === "damaged_sidecar_removed"), "no removal entry is published").toEqual([]);

    // The operator clears it; a later erase of another record verifies.
    await clearDamagedSidecars(openStore(), { actorKind: "operator" });
    expect(await damagedEntries(dir), "the operator clear removed the entry").toEqual([]);
    const bo = await openStore().put({ ...base, content: "Bo keeps the spare key ERASURE_CANARY_94", tags: ["Bo"] });
    const later = await verifiablyDeleteMemory(openStore(), bo.id, FAST);
    expect(later.deleted).toBe(true);
    expect(later.verified).toBe(true);
    expect(later.physicalResidual).toBe(false);
  });

  it("a clear legacy-named file of unknown content that does not parse gives verified:false for an id the store did not hold, by the one reason", async () => {
    const { dir, legacy, openStore } = await aliased();
    const cut = `{"version": 1, "tombstones": [{"record": {"content": "${ANA}"`;
    await writeFile(legacy, cut, { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(openStore(), "mem_not_held", FAST);
    expect(receipt.verified).toBe(false);
    expect(receipt.physicalResidual).toBe(true);
    expect((receipt as { physicalResidualReason?: unknown }).physicalResidualReason).toBe("damaged_sidecar_present");
    expect(JSON.stringify(receipt)).not.toContain("ERASURE_CANARY");
    const kept = await damagedEntries(dir);
    expect(kept).toHaveLength(1);
    expect(await readFile(path.join(dir, kept[0]!), "utf8")).toBe(cut);
  });

  it("a legacy-named sidecar that parses but is not corroborated by the log is kept, not adopted, and the erase of the live record runs", async () => {
    const { dir, ana, legacy, openStore } = await aliased();
    const body = JSON.stringify({ version: 1, tombstones: [{ record: { ...ana, content: ANA }, tombstonedAt: "2026-01-01T00:00:00.000Z", reason: "decay-eviction" }] });
    await writeFile(legacy, body, { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(openStore(), ana.id, FAST);
    expect(await readFile(legacy, "utf8")).toBe(body); // not adopted, not removed
    expect(receipt.deleted, "the erase of the live record ran").toBe(true);
    expect(receipt.verified, "a legacy-named file the store did not adopt still holds Ana's clear text: the receipt is not verified").toBe(false);
    expect(receipt.physicalResidual).toBe(true);
    expect(await openStore().get(ana.id)).toBeUndefined();
    expect(await damagedEntries(dir), "a file that parses is not a damaged entry").toEqual([]);
    expect((await openStore().listOperations()).filter((operation) => operation.metadata?.op === "damaged_sidecar_removed")).toEqual([]);
  });

  it("a store opened through the file symlink itself refuses the write and the read, and the link and the real document stay as they were", async () => {
    const { dir, real, alias, ana } = await aliased();
    const before = await readFile(real);
    const throughLink = new FileMemoryStore(alias, { embedder: null, encryption: false } as never);
    await expect(throughLink.put({ ...base, content: "Bo keeps the spare key ERASURE_CANARY_95", tags: ["Bo"] })).rejects.toThrow(StoreFileRefusedError);
    await expect(throughLink.get(ana.id)).rejects.toThrow(StoreFileRefusedError);
    expect((await lstat(alias)).isSymbolicLink(), "the link is still a link").toBe(true);
    expect(await readFile(real), "the real document is unchanged").toEqual(before);
    expect((await readdir(dir)).sort(), "nothing new exists beside it").toEqual(["link.json", "memory.json"]);
  });
});
