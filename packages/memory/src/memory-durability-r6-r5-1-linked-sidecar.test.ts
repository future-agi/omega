/**
 * R6 durability line, finding R5-1: the tombstone sidecar name of a clear store holds a link to a parseable sidecar another store wrote (a symlink, or a
 * hard link to that store's sidecar file). The store does not read through the link as its own sidecar: listTombstones shows no foreign entry,
 * restore(id) of a foreign id writes nothing (the document and the foreign sidecar stay byte-identical, whether the call rejects or answers), and the
 * erase receipt of a live id is verified:false with physicalResidual:true and a value-free reason. A sealed store with a symlink at its sidecar name
 * is held to the same three outcomes.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>; no network.
 */
import { linkSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { FileMemoryStore } from "./stores/memory.js";
import { memoryDeletionReceiptToJson, verifiablyDeleteMemory } from "./memory-deletion.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_611";
const BO = "Bo keeps the spare key ERASURE_CANARY_612";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const CLEAR = { embedder: null, selector: null, encryption: false } as const;
const clearStore = (file: string) => new FileMemoryStore(file, CLEAR as never);

type LinkKind = "symlink" | "hardlink";

/**
 * Two clear stores in sibling dirs. The foreign one parked Bo, so its sidecar parses (same posture as this store). This store holds Ana live, and
 * its sidecar name is a link (of `kind`) to the foreign sidecar.
 */
async function planted(kind: LinkKind) {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-r5-1-")));
  dirs.push(top);
  const dir = path.join(top, "store"), other = path.join(top, "other");
  await mkdir(dir);
  await mkdir(other);
  const foreignFile = path.join(other, "memory.json");
  const foreign = clearStore(foreignFile);
  const bo = await foreign.put({ ...base, content: BO, tags: ["Bo"] });
  await foreign.tombstone(bo.id, { reason: "decay-eviction" });
  const foreignSidecar = `${foreignFile}.tombstones.json`;
  expect(readFileSync(foreignSidecar, "utf8"), "the foreign sidecar parks Bo").toContain("ERASURE_CANARY_612");
  const file = path.join(dir, "memory.json");
  const ana = await clearStore(file).put({ ...base, content: ANA, tags: ["Ana"] });
  const sidecar = `${file}.tombstones.json`;
  if (kind === "symlink") await symlink(foreignSidecar, sidecar);
  else linkSync(foreignSidecar, sidecar);
  return { top, dir, other, file, sidecar, foreignSidecar, foreignBytes: readFileSync(foreignSidecar), ana, bo };
}

const settle = async <T>(run: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> => {
  try { return { ok: true, value: await run() }; } catch { return { ok: false }; }
};

for (const kind of ["symlink", "hardlink"] as const) {
  describe(`R5-1: a ${kind} at the sidecar name to a parseable foreign sidecar`, () => {
    it("listTombstones shows no foreign entry", async () => {
      const at = await planted(kind);
      const listed = await settle(() => clearStore(at.file).listTombstones());
      const ids = listed.ok ? listed.value.map((tombstone) => tombstone.id) : [];
      expect(ids, `listTombstones through a ${kind} at the sidecar name lists no foreign id`).not.toContain(at.bo.id);
      expect(readFileSync(at.foreignSidecar).equals(at.foreignBytes), "the foreign sidecar is byte-identical").toBe(true);
    });

    it("restore(id) of the foreign id writes nothing: the document and the foreign sidecar are byte-identical, and Bo is not live here", async () => {
      const at = await planted(kind);
      const documentBefore = readFileSync(at.file);
      const outcome = await settle(() => clearStore(at.file).restore(at.bo.id));
      if (outcome.ok) expect(outcome.value, "a restore that answers restores nothing").toBeUndefined();
      expect(readFileSync(at.file).equals(documentBefore), `restore through a ${kind} at the sidecar name left the document byte-identical`).toBe(true);
      expect(readFileSync(at.foreignSidecar).equals(at.foreignBytes), "the foreign sidecar is byte-identical").toBe(true);
      expect((await clearStore(at.file).list()).map((record) => record.id), "Bo is not live in this store").not.toContain(at.bo.id);
    });

    it("the erase receipt of Ana is verified:false with physicalResidual:true and a value-free reason", async () => {
      const at = await planted(kind);
      const receipt = await verifiablyDeleteMemory(clearStore(at.file), at.ana.id, FAST);
      expect(receipt.deleted, "the erase of the live record ran").toBe(true);
      expect(receipt.verified, `the receipt over a ${kind} at the sidecar name is not verified`).toBe(false);
      expect(receipt.physicalResidual, "physicalResidual is true").toBe(true);
      expect((receipt as { physicalResidualReason?: unknown }).physicalResidualReason, "the machine reason").toBe(kind === "symlink" ? "damaged_sidecar_present" : "hardlinked_store_file");
      const json = JSON.stringify(memoryDeletionReceiptToJson(receipt)) + JSON.stringify(receipt);
      for (const secret of [at.top, "ERASURE_CANARY", "tombstones.json", "damaged-"]) expect(json, `the receipt JSON holds no ${secret}`).not.toContain(secret);
      expect(readFileSync(at.foreignSidecar).equals(at.foreignBytes), "the foreign sidecar is byte-identical").toBe(true);
    });
  });
}

describe("R5-1: a symlink at the sealed sidecar name to another sealed store's sidecar", () => {
  const sealedStore = (file: string) => new FileMemoryStore(file, { embedder: null, selector: null } as never);
  async function sealedPlanted() {
    const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-r5-1-sealed-")));
    dirs.push(top);
    const dir = path.join(top, "store"), other = path.join(top, "other");
    await mkdir(dir);
    await mkdir(other);
    const foreignFile = path.join(other, "memory.json");
    const foreign = sealedStore(foreignFile);
    const bo = await foreign.put({ ...base, content: BO, tags: ["Bo"] });
    await foreign.tombstone(bo.id, { reason: "decay-eviction" });
    const foreignSidecar = `${foreignFile}.tombstones.json`;
    const file = path.join(dir, "memory.json");
    const ana = await sealedStore(file).put({ ...base, content: ANA, tags: ["Ana"] });
    await symlink(foreignSidecar, `${file}.tombstones.json`);
    return { top, file, foreignSidecar, foreignBytes: readFileSync(foreignSidecar), ana, bo };
  }

  it("restore(id) of the foreign id writes nothing, listTombstones lists no foreign id, and the erase receipt of Ana is verified:false with physicalResidual:true", async () => {
    const at = await sealedPlanted();
    const documentBefore = readFileSync(at.file);
    const restored = await settle(() => sealedStore(at.file).restore(at.bo.id));
    if (restored.ok) expect(restored.value, "a restore that answers restores nothing").toBeUndefined();
    expect(readFileSync(at.file).equals(documentBefore), "the document is byte-identical after the restore").toBe(true);
    const listed = await settle(() => sealedStore(at.file).listTombstones());
    expect(listed.ok ? listed.value.map((tombstone) => tombstone.id) : [], "no foreign id is listed").not.toContain(at.bo.id);
    const receipt = await verifiablyDeleteMemory(sealedStore(at.file), at.ana.id, FAST);
    expect(receipt.deleted, "the erase of the live record ran").toBe(true);
    expect(receipt.verified, "the receipt over a symlink at the sealed sidecar name is not verified").toBe(false);
    expect(receipt.physicalResidual, "physicalResidual is true").toBe(true);
    expect((receipt as { physicalResidualReason?: unknown }).physicalResidualReason, "the machine reason").toBe("damaged_sidecar_present");
    const json = JSON.stringify(memoryDeletionReceiptToJson(receipt)) + JSON.stringify(receipt);
    for (const secret of [at.top, "ERASURE_CANARY", "tombstones.json", "damaged-"]) expect(json, `the receipt JSON holds no ${secret}`).not.toContain(secret);
    expect(readFileSync(at.foreignSidecar).equals(at.foreignBytes), "the foreign sidecar is byte-identical").toBe(true);
  });
});
