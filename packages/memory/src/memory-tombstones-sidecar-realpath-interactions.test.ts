/**
 * The real-path tombstone sidecar and its migration, against the repairs that landed with the sealing line (F1-F4, C4/C5).
 *
 * A `FileMemoryStore` resolves its store root once, in the constructor; the root, or a parent above it, may be a symlink and works
 * as before. A symlink at the document name is refused: a write rejects with `StoreFileRefusedError` (code
 * `MEM_STORE_FILE_REFUSED`, "A write into the memory store directory was refused: target is symlink. Nothing was written."), a
 * read of the document through it rejects too, and nothing is written to the link target or outside the store. These tests open
 * the store through the real document path; `link.json`, a symlink to the document, is a leftover name sitting beside it, and the
 * sidecar an earlier release named from it (`link.json.tombstones.json`) is migrated by a store opened on the real path. A store
 * opened through `link.json` is refused (see I5 and the checks in `expectOneSharedSidecar`).
 *
 * - I1 (temp sweep): a temp beside the real-path sidecar (`<realpath>.tombstones.json.<16 hex>`) is removed by the next locked open and
 *   by a plain locked write. A temp beside a legacy sidecar stays while its sidecar has not migrated (a failed migration keeps both),
 *   and goes with the legacy sidecar once the migration succeeded.
 * - I2 (erased wins): a legacy sidecar that holds an erased id does not park it again; the repair on the migrated sidecar writes one
 *   value-free `parked_copy_repair` entry (reason `erased`) and no copy of the record survives.
 * - I3 (live wins): a legacy sidecar that holds an id that is live in the document does not park it again; one value-free entry
 *   (reason `live_wins`), and the live record is untouched.
 * - I4 (parked conflict): a refusal sees an id that only the legacy-named sidecar parks, because the migration runs first in the lock;
 *   a migration that fails fails the call and leaves the document and the legacy sidecar as they were.
 * Synthetic records (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as tombstones from "./stores/memory-tombstones.js";
import { openMemoryTombstoneSidecar, sealMemoryTombstoneSidecar, sealedMemoryFileDocumentId } from "./stores/memory-file-encryption.js";
import { FileMemoryStore } from "./stores/memory.js";

const NO_LEGS = { embedder: null } as const;
const base = { scope: "workspace" as const, workspaceId: "w", kind: "working" as const, tags: [], importance: 0.5 };
const PARKED_CONFLICT = { code: "parked_conflict", count: 1 } as const;
const SUFFIX = ".tombstones.json";
const CANARY = /ERASURE_CANARY_\d/;
type MigrationProbe = { step?: (name: string) => void };
const probeOf = (): MigrationProbe | undefined => (tombstones as unknown as { memoryTombstoneSidecarMigrationProbe?: MigrationProbe }).memoryTombstoneSidecarMigrationProbe;
const dirs: string[] = [];
afterEach(async () => {
  const probe = probeOf();
  if (probe !== undefined) delete probe.step;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
const storeOn = (file: string, key: Buffer | false) => new FileMemoryStore(file, { ...NO_LEGS, ...(key === false ? { encryption: false } : { encryption: { key } }) });
const ids = (entries: readonly { readonly id: string }[]) => entries.map((entry) => entry.id).sort();
const exists = async (file: string) => readFile(file).then(() => true, () => false);
const sidecars = async (dir: string) => (await readdir(dir)).filter((name) => name.endsWith(SUFFIX)).sort();
const tempNames = async (dir: string) => (await readdir(dir)).filter((name) => /\.tombstones\.json\.[0-9a-f]{16}$/.test(name)).sort();

/** Every file in `dir` that holds `text`. */
async function filesHolding(dir: string, pattern: RegExp): Promise<string[]> {
  const held: string[] = [];
  for (const name of await readdir(dir)) if (pattern.test(await readFile(path.join(dir, name), "utf8"))) held.push(name);
  return held;
}

/**
 * A sidecar as the previous release leaves it for a store opened through link.json: Bo parked at link.json.tombstones.json, sealed
 * under the name link.json; the document is then renamed to memory.json and link.json made a symlink to it. Ana and Cy stay live.
 */
async function legacyFixture(key: Buffer | false = randomBytes(32), parkCyToo = false) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sidecar-realpath-i-"));
  dirs.push(dir);
  const real = path.join(dir, "memory.json"), alias = path.join(dir, "link.json");
  const old = storeOn(alias, key);
  const ana = await old.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
  const bo = await old.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
  const cy = await old.put({ ...base, content: "ERASURE_CANARY_3 Cy restocks the seed trays" });
  const bundle = await old.exportSnapshot(); // taken while Bo was live
  expect(await old.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
  if (parkCyToo) expect(await old.tombstone(cy.id, { reason: "decay-eviction" })).toBeDefined();
  await asPreviousRelease(key, alias, `${alias}${SUFFIX}`);
  await rename(alias, real);
  await symlink("memory.json", alias);
  const legacy = `${alias}${SUFFIX}`;
  expect(await sidecars(dir)).toEqual(["link.json.tombstones.json"]);
  return { dir, key, real, alias, legacy, bundle, ana, bo, cy };
}

/**
 * Rewrite a sealed sidecar in the form the previous release wrote: bound to the document's file name, with no document identity.
 * The store under test writes the identity-bound form, so a fixture that stands for the previous release converts it.
 */
async function asPreviousRelease(key: Buffer | false, document: string, sidecar: string): Promise<void> {
  if (key === false) return;
  const raw = await readFile(sidecar, "utf8");
  const text = openMemoryTombstoneSidecar(key, document, raw, sidecar, sealedMemoryFileDocumentId(await readFile(document, "utf8")));
  await writeFile(sidecar, sealMemoryTombstoneSidecar(key, document, text), { mode: 0o600 });
}

/** The `parked_copy_repair` entries of the operation log, each value-free: no id, content, tag or canary of any fixture. */
async function repairEntries(store: FileMemoryStore, fixtures: readonly { id: string; content: string }[]) {
  const entries = (await store.listOperations()).filter((op) => op.metadata?.op === "parked_copy_repair");
  for (const entry of entries) {
    const text = JSON.stringify(entry);
    expect(text).not.toMatch(CANARY);
    expect(entry).not.toHaveProperty("memoryId");
    for (const record of fixtures) {
      expect(text).not.toContain(record.id);
      expect(text).not.toContain(record.content);
      expect(text).not.toContain(createHash("sha256").update(record.id).digest("hex")); // keyed, not the plain digest of the id
    }
    expect(entry.metadata?.idHashes as unknown[]).toHaveLength(entry.metadata?.count as number);
  }
  return entries.map((entry) => ({ reason: entry.metadata?.reason, count: entry.metadata?.count }));
}

/** After the repair: a store object parks Ana through the real name into the one real-path sidecar, and a store opened through the symlink is refused. */
async function expectOneSharedSidecar(dir: string, key: Buffer | false, real: string, alias: string, ana: { id: string }): Promise<void> {
  expect(await storeOn(real, key).tombstone(ana.id, { reason: "decay-eviction" })).toBeDefined();
  expect(await sidecars(dir)).toEqual(["memory.json.tombstones.json"]);
  expect(ids(await storeOn(real, key).listTombstones())).toEqual([ana.id]);
  const sidecarBefore = await readFile(`${real}${SUFFIX}`, "utf8");
  await expect(storeOn(alias, key).listTombstones()).rejects.toMatchObject({ code: "MEM_STORE_FILE_REFUSED" });
  expect(await readFile(`${real}${SUFFIX}`, "utf8")).toBe(sidecarBefore);
  expect(await sidecars(dir)).toEqual(["memory.json.tombstones.json"]);
}

describe("I1: the sidecar temp sweep and the legacy sidecar", () => {
  for (const sealed of [true, false] as const) {
    it(`I1: ${sealed ? "sealed" : "clear-text"}: a temp beside the real-path sidecar goes at the next locked open and at a plain write, through the real name; a legacy sidecar and its temp stay while the migration has not succeeded`, async () => {
      const { dir, key, real, legacy, bo } = await legacyFixture(sealed ? randomBytes(32) : false);
      const realTemp = `${real}${SUFFIX}.0123456789abcdef`, legacyTemp = `${legacy}.fedcba9876543210`;
      const legacyBytes = await readFile(legacy);
      await writeFile(realTemp, legacyBytes, { mode: 0o600 }); // what a crash between the temp write and the rename leaves
      await writeFile(legacyTemp, legacyBytes, { mode: 0o600 });
      // A failed migration keeps the legacy sidecar and its temp; the sweep at the lock still removes the real-path temp.
      probeOf()!.step = (name) => { if (name === "publish") throw new Error("injected publish failure"); };
      await expect(storeOn(real, key).listTombstones()).rejects.toThrow("injected publish failure");
      expect(await exists(legacy)).toBe(true);
      expect(await exists(legacyTemp)).toBe(true);
      expect(await exists(realTemp)).toBe(false);
      expect(await sidecars(dir)).toEqual(["link.json.tombstones.json"]);
      // A temp beside the real-path name a crash leaves while the migration is still pending goes with a plain locked write.
      await writeFile(realTemp, legacyBytes, { mode: 0o600 });
      delete probeOf()!.step;
      const store = storeOn(real, key);
      await store.put({ ...base, content: "Dee writes while the migration is pending" });
      expect(await exists(realTemp)).toBe(false);
      // The migration succeeded: the legacy sidecar and the temp beside it are gone, and the parked copy is at the real-path name.
      expect(await exists(legacy)).toBe(false);
      expect(await tempNames(dir)).toEqual([]);
      expect(await sidecars(dir)).toEqual(["memory.json.tombstones.json"]);
      expect(ids(await storeOn(real, key).listTombstones())).toEqual([bo.id]);
      if (sealed) expect(await filesHolding(dir, CANARY)).toEqual([]);
    });
  }

  it("I1: an erase leaves no canary in the directory: temps beside the real-path and the legacy name go with the migration (clear text)", async () => {
    const { dir, key, real, alias, legacy, ana, bo } = await legacyFixture(false);
    const legacyBytes = await readFile(legacy);
    await writeFile(`${real}${SUFFIX}.0123456789abcdef`, legacyBytes, { mode: 0o600 });
    await writeFile(`${legacy}.fedcba9876543210`, legacyBytes, { mode: 0o600 });
    const store = storeOn(real, key);
    await store.delete(bo.id, { redactContent: true });
    expect(ids(await store.listTombstones())).toEqual([]);
    expect(await tempNames(dir)).toEqual([]);
    expect(await filesHolding(dir, /ERASURE_CANARY_2/)).toEqual([]);
    await expectOneSharedSidecar(dir, key, real, alias, ana);
  });
});

describe("I5: a crash temp beside a legacy name whose sidecar is absent", () => {
  it("I5: clear-text, opened through memory.json: the temp beside link.json.tombstones.json goes at the next locked open and holds no canary after an erase", async () => {
    const { dir, key, real, alias, legacy, ana } = await legacyFixture(false);
    const legacyBytes = await readFile(legacy);
    await rm(legacy); // the earlier release's sidecar is gone (it emptied), and a crash left only a temp of its first write
    const orphan = `${legacy}.0123456789abcdef`;
    await writeFile(orphan, legacyBytes, { mode: 0o600 });
    const keep = [`${legacy}.0123456789abcde`, `${legacy}.0123456789ABCDEF`, path.join(dir, `other.json${SUFFIX}.0123456789abcdef`)];
    for (const name of keep) await writeFile(name, "synthetic, no record text\n");
    const store = storeOn(real, key);
    await store.listTombstones();
    expect(await exists(orphan)).toBe(false);
    for (const name of keep) expect(await exists(name), name).toBe(true);
    expect(await filesHolding(dir, /ERASURE_CANARY_2/)).toEqual([]);
    await expectOneSharedSidecar(dir, key, real, alias, ana);
  });

  it("I5: opened through link.json, a store is refused and the temp beside link.json.tombstones.json is left as it was", async () => {
    const { dir, key, alias, legacy } = await legacyFixture(false);
    const legacyBytes = await readFile(legacy);
    await rm(legacy);
    const orphan = `${legacy}.0123456789abcdef`;
    await writeFile(orphan, legacyBytes, { mode: 0o600 });
    await expect(storeOn(alias, key).listTombstones()).rejects.toMatchObject({ code: "MEM_STORE_FILE_REFUSED" });
    await expect(storeOn(alias, key).put({ ...base, content: "Dee writes through the link" })).rejects.toMatchObject({ code: "MEM_STORE_FILE_REFUSED" });
    expect(await readFile(orphan)).toEqual(legacyBytes);
    expect(await sidecars(dir)).toEqual([]);
  });

  it("I5: a plain locked write through the real name sweeps it too, and a temp beside a legacy sidecar that still has to migrate stays", async () => {
    const { dir, key, real, alias, legacy, bo } = await legacyFixture(false);
    const bytes = await readFile(legacy);
    const pending = `${legacy}.fedcba9876543210`;
    await writeFile(pending, bytes, { mode: 0o600 });
    probeOf()!.step = (name) => { if (name === "publish") throw new Error("injected publish failure"); };
    await expect(storeOn(real, key).put({ ...base, content: "Dee writes while the migration fails" })).rejects.toThrow("injected publish failure");
    expect(await exists(pending)).toBe(true); // its sidecar has not migrated
    delete probeOf()!.step;
    await storeOn(real, key).put({ ...base, content: "Dee writes after the migration" });
    expect(await exists(pending)).toBe(false);
    const orphan = `${alias}${SUFFIX}.0123456789abcdef`;
    await writeFile(orphan, bytes, { mode: 0o600 }); // no legacy sidecar is left: this temp is an orphan
    await storeOn(real, key).put({ ...base, content: "Dee writes again" });
    expect(await exists(orphan)).toBe(false);
    expect(await sidecars(dir)).toEqual(["memory.json.tombstones.json"]);
    expect(ids(await storeOn(real, key).listTombstones())).toEqual([bo.id]); // Bo, parked under the legacy name, is at the real-path name
  });
});

describe("I2: a legacy sidecar that holds an erased id", () => {
  for (const sealed of [true, false] as const) {
    it(`I2: ${sealed ? "sealed" : "clear-text"}: the migration drops it (erased wins) and the repair writes one value-free entry`, async () => {
      const { dir, key, real, alias, legacy, ana, bo, cy } = await legacyFixture(sealed ? randomBytes(32) : false);
      const store = storeOn(real, key);
      // Bo goes on the erased list while the legacy sidecar is out of reach (a writer of the previous release that opened
      // memory.json does not see link.json.tombstones.json), and the legacy sidecar then comes back with Bo still parked in it.
      await rename(legacy, `${legacy}.away`);
      await store.delete(bo.id, { redactContent: true });
      await rename(`${legacy}.away`, legacy);
      const through = storeOn(real, key);
      expect(ids(await through.listTombstones())).toEqual([]);
      expect(await sidecars(dir)).toEqual([]);
      expect(await exists(legacy)).toBe(false);
      expect(await repairEntries(through, [ana, bo, cy])).toEqual([{ reason: "erased", count: 1 }]);
      expect(ids(await through.list())).not.toContain(bo.id);
      expect(await filesHolding(dir, /ERASURE_CANARY_2/)).toEqual([]);
      expect(await through.restore(bo.id)).toBeUndefined(); // no parked copy is left to put back
      expect(ids(await through.list())).not.toContain(bo.id);
      await expectOneSharedSidecar(dir, key, real, alias, ana);
    });
  }

  it("I2: a plain write migrates too, and a second open writes no second entry", async () => {
    const { dir, key, real, alias, legacy, ana, bo, cy } = await legacyFixture();
    const store = storeOn(real, key);
    await rename(legacy, `${legacy}.away`);
    await store.delete(bo.id, { redactContent: true });
    await rename(`${legacy}.away`, legacy);
    const through = storeOn(real, key);
    await through.put({ ...base, content: "Dee writes through the real name" });
    expect(await exists(legacy)).toBe(false);
    expect(ids(await through.listTombstones())).toEqual([]);
    expect(ids(await storeOn(real, key).listTombstones())).toEqual([]);
    expect(await repairEntries(storeOn(real, key), [ana, bo, cy])).toEqual([{ reason: "erased", count: 1 }]);
    expect(await sidecars(dir)).toEqual([]);
    await expectOneSharedSidecar(dir, key, real, alias, ana);
  });
});

describe("I3: a legacy sidecar that holds an id that is live in the document", () => {
  it("I3: live wins: the migration does not park it again, the live record is kept and the repair writes one value-free entry", async () => {
    const { dir, key, real, alias, legacy, bundle, ana, bo, cy } = await legacyFixture();
    // A writer that cannot see the legacy sidecar (it is hidden here) restores the snapshot that holds Bo: Bo is live.
    await rename(legacy, `${legacy}.away`);
    await storeOn(real, key).restoreSnapshot(bundle);
    await rename(`${legacy}.away`, legacy);
    const through = storeOn(real, key);
    expect(ids(await through.listTombstones())).toEqual([]);
    expect((await through.get(bo.id))?.content).toBe(bo.content);
    expect(await sidecars(dir)).toEqual([]);
    expect(await exists(legacy)).toBe(false);
    expect(await repairEntries(through, [ana, bo, cy])).toEqual([{ reason: "live_wins", count: 1 }]);
    expect(await through.restore(bo.id)).toBeUndefined(); // nothing parked: no second copy to put back over the live one
    expect((await through.get(bo.id))?.content).toBe(bo.content);
    await expectOneSharedSidecar(dir, key, real, alias, ana);
  });

  it("I3: a live id and an erased id in the same legacy sidecar give one value-free entry per reason", async () => {
    const { dir, key, real, alias, legacy, bundle, ana, bo, cy } = await legacyFixture(randomBytes(32), true);
    const store = storeOn(real, key);
    await rename(legacy, `${legacy}.away`);
    await store.restoreSnapshot(bundle); // Bo is live (the snapshot holds Bo and Cy)
    await store.delete(cy.id, { redactContent: true }); // Cy is erased
    await rename(`${legacy}.away`, legacy);
    const through = storeOn(real, key);
    expect(ids(await through.listTombstones())).toEqual([]);
    expect(await repairEntries(through, [ana, bo, cy])).toEqual([{ reason: "erased", count: 1 }, { reason: "live_wins", count: 1 }]);
    expect((await through.get(bo.id))?.content).toBe(bo.content);
    expect(await sidecars(dir)).toEqual([]);
    expect(await filesHolding(dir, /ERASURE_CANARY_3/)).toEqual([]);
    await expectOneSharedSidecar(dir, key, real, alias, ana);
  });
});

describe("I4: a parked_conflict refusal reads the migrated sidecar", () => {
  it("I4: restoreSnapshot and importPortableState through the real name see the id only the legacy-named sidecar parks", async () => {
    const { dir, key, real, legacy, bundle, bo } = await legacyFixture();
    const boRecord = bundle.records.find((record) => record.id === bo.id)!;
    await expect(storeOn(real, key).restoreSnapshot(bundle)).rejects.toMatchObject(PARKED_CONFLICT);
    expect(await exists(legacy)).toBe(false); // the refusal ran after the migration, in the same lock
    expect(await sidecars(dir)).toEqual(["memory.json.tombstones.json"]);
    await expect(storeOn(real, key).importPortableState({ records: [boRecord], blocks: [], links: [], operations: [] })).rejects.toMatchObject(PARKED_CONFLICT);
    expect(ids(await storeOn(real, key).list())).not.toContain(bo.id);
  });

  it("I4: a migration that fails fails the refusal's call with it: nothing is written, the legacy sidecar stays, and the next call refuses", async () => {
    const { dir, key, real, legacy, bundle, bo } = await legacyFixture();
    const before = await readFile(real, "utf8");
    probeOf()!.step = (name) => { if (name === "publish") throw new Error("injected publish failure"); };
    await expect(storeOn(real, key).restoreSnapshot(bundle)).rejects.toThrow("injected publish failure");
    expect(await readFile(real, "utf8")).toBe(before);
    expect(await exists(legacy)).toBe(true);
    expect(await sidecars(dir)).toEqual(["link.json.tombstones.json"]);
    delete probeOf()!.step;
    await expect(storeOn(real, key).restoreSnapshot(bundle)).rejects.toMatchObject(PARKED_CONFLICT);
    expect(ids(await storeOn(real, key).listTombstones())).toEqual([bo.id]);
  });
});
