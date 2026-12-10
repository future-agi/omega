/**
 * The tombstone sidecar is named from the document's real path (fi-security ruling, sidecar realpath follow-up).
 *
 * A `FileMemoryStore` resolves its store root (the directory that holds the document path it was constructed with) once, in the
 * constructor. The root itself, or a parent above it, may be a symlink and works as before: writes land in the real directory and
 * the link stays a link. A symlink at the document name (a file symlink, dangling or not) is refused: a write rejects with
 * `StoreFileRefusedError` (code `MEM_STORE_FILE_REFUSED`, "A write into the memory store directory was refused: target is symlink.
 * Nothing was written."), a read of the document through it rejects too, and nothing is written to the link target or outside the
 * store. A symlink at the sidecar, lock, key or read-log name is not followed either.
 *
 * The sidecar `<realpath>.tombstones.json` follows the document's real path, and its seal binds the real file name. A sidecar an
 * earlier release wrote under a symlink spelling (`<link>.tombstones.json`, with `<link>` a symlink to the document beside it) is
 * a leftover name sitting next to the document: a store opened through the real document path migrates it once, inside the file
 * lock: verified under its old associated data (the leftover name), merged by id with any sidecar at the real-path name (the newer
 * parked version wins, with one value-free warning), re-sealed under the real name, published atomically, and only then removed. A
 * failure at any step leaves the old sidecar intact for the next locked open; a sidecar that does not verify is skipped, and is not
 * re-sealed or deleted. A store opened through the symlink itself is refused and touches none of these files.
 *
 * A hard link is not an alias of the document: the store publishes by temp file and rename, so the first write splits the two
 * names into two files, each its own store with its own sidecar. Synthetic records (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { link, lstat, mkdtemp, readFile, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as tombstones from "./stores/memory-tombstones.js";
import { openMemoryTombstoneSidecar, sealMemoryTombstoneSidecar, sealedMemoryFileDocumentId } from "./stores/memory-file-encryption.js";
import { FileMemoryStore, MemoryFileKeyError } from "./stores/memory.js";
import type { MemoryRecord } from "./stores/memory.js";

const NO_LEGS = { embedder: null } as const;
const base = { scope: "workspace" as const, workspaceId: "w", kind: "working" as const, tags: [], importance: 0.5 };
const PARKED_CONFLICT = { code: "parked_conflict", count: 1 } as const;
const SUFFIX = ".tombstones.json";
type MigrationProbe = { step?: (name: string) => void };
const probeOf = (): MigrationProbe | undefined => (tombstones as unknown as { memoryTombstoneSidecarMigrationProbe?: MigrationProbe }).memoryTombstoneSidecarMigrationProbe;
const dirs: string[] = [];
afterEach(async () => {
  const probe = probeOf();
  if (probe !== undefined) delete probe.step;
  vi.restoreAllMocks();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sidecar-realpath-"));
  dirs.push(dir);
  return dir;
}
async function bytes(file: string): Promise<string | undefined> {
  try { return await readFile(file, "utf8"); } catch { return undefined; }
}
const portable = (records: readonly MemoryRecord[]) => ({ records, blocks: [], links: [], operations: [] });
const ids = (entries: readonly { readonly id: string }[]) => entries.map((entry) => entry.id).sort();
const sidecars = async (dir: string) => (await readdir(dir)).filter((name) => name.endsWith(SUFFIX)).sort();
const storeOn = (file: string, key: Buffer) => new FileMemoryStore(file, { ...NO_LEGS, encryption: { key } });
/** The process warnings the migration emits (value-free: op, reason and count). */
const migrationWarnings = (spy: ReturnType<typeof vi.spyOn>) =>
  spy.mock.calls.filter((call) => JSON.stringify(call[1] ?? "").includes("OMEGA_MEMORY_TOMBSTONE_SIDECAR_MERGED"));

/** memory.json with Ana, Bo and Cy live, and link.json, a file symlink to it (a store opened through link.json is refused). */
async function linkedDocument() {
  const dir = await scratchDir();
  const key = randomBytes(32);
  const real = path.join(dir, "memory.json");
  const alias = path.join(dir, "link.json");
  const x = storeOn(real, key);
  const ana = await x.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
  const bo = await x.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
  const cy = await x.put({ ...base, content: "ERASURE_CANARY_3 Cy restocks the seed trays" });
  await symlink("memory.json", alias);
  return { dir, key, real, alias, x, ana, bo, cy };
}

/**
 * A sidecar exactly as the previous release (tree T) leaves it for a store opened through link.json: a store on a real file named
 * link.json parks Bo, and the document is then renamed to memory.json and link.json made a symlink to it. The sidecar stays at
 * link.json.tombstones.json, sealed under the name link.json, as a leftover beside the document; the store under test is opened
 * through memory.json.
 */
async function legacySidecar() {
  const dir = await scratchDir();
  const key = randomBytes(32);
  const real = path.join(dir, "memory.json");
  const alias = path.join(dir, "link.json");
  const old = storeOn(alias, key);
  const ana = await old.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
  const bo = await old.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
  const cy = await old.put({ ...base, content: "ERASURE_CANARY_3 Cy restocks the seed trays" });
  const bundle = await old.exportSnapshot(); // taken while Bo was live
  expect(await old.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
  await asPreviousRelease(key, alias, `${alias}${SUFFIX}`);
  await rename(alias, real);
  await symlink("memory.json", alias);
  const legacy = `${alias}${SUFFIX}`;
  const legacyBytes = (await bytes(legacy))!;
  expect(legacyBytes).toBeDefined();
  expect(await sidecars(dir)).toEqual(["link.json.tombstones.json"]);
  return { dir, key, real, alias, legacy, legacyBytes, bundle, ana, bo, cy };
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

/** The sealed sidecar at the real-path name opens under the document's identity, and under no file name and no other identity. */
function expectResealedUnderRealName(key: Buffer, real: string, alias: string, raw: string): string {
  const documentId = sealedMemoryFileDocumentId(readFileSync(real, "utf8"));
  expect(documentId).toMatch(/^[0-9a-f]{32}$/);
  expect(sealedMemoryFileDocumentId(raw)).toBe(documentId);
  const text = openMemoryTombstoneSidecar(key, real, raw, `${real}${SUFFIX}`, documentId);
  expect(() => openMemoryTombstoneSidecar(key, alias, raw, `${real}${SUFFIX}`)).toThrow(MemoryFileKeyError);
  expect(() => openMemoryTombstoneSidecar(key, real, raw, `${real}${SUFFIX}`, "0".repeat(32))).toThrow(MemoryFileKeyError);
  expect(raw).not.toContain("ERASURE_CANARY");
  return text;
}

/** The refusal a store opened through a file symlink at the document name answers every operation with. */
const REFUSED = { name: "StoreFileRefusedError", code: "MEM_STORE_FILE_REFUSED", message: "A write into the memory store directory was refused: target is symlink. Nothing was written." };
/** Every file name in `dir` with its bytes (a symlink is read through, so its own kind is checked apart). */
async function snapshotOf(dir: string): Promise<Record<string, string | null>> {
  const taken: Record<string, string | null> = {};
  for (const name of (await readdir(dir)).sort()) taken[name] = (await lstat(path.join(dir, name))).isSymbolicLink() ? `-> ${await readlink(path.join(dir, name))}` : await bytes(path.join(dir, name)) ?? null;
  return taken;
}

describe("R1: a store opened through a file symlink at the document name is refused and leaves the real document and its sidecar alone", () => {
  it("R1: a store on link.json rejects every write and read with the store-file refusal; the link stays a link and nothing is written", async () => {
    const { dir, key, alias, real, x, bo } = await linkedDocument();
    const y = storeOn(alias, key);
    const bundle = await x.exportSnapshot();
    const boRecord = bundle.records.find((record) => record.id === bo.id)!;
    const before = await snapshotOf(dir);
    await expect(y.put({ ...base, content: "Dee writes through the link" })).rejects.toMatchObject(REFUSED);
    await expect(y.tombstone(bo.id, { reason: "decay-eviction" })).rejects.toMatchObject(REFUSED);
    await expect(y.restoreSnapshot(bundle)).rejects.toMatchObject(REFUSED);
    await expect(y.importPortableState(portable([boRecord]))).rejects.toMatchObject(REFUSED);
    await expect(y.list()).rejects.toMatchObject({ code: "MEM_STORE_FILE_REFUSED" });
    await expect(y.listTombstones()).rejects.toMatchObject({ code: "MEM_STORE_FILE_REFUSED" });
    expect((await lstat(alias)).isSymbolicLink()).toBe(true);
    expect(await readlink(alias)).toBe("memory.json");
    expect(await snapshotOf(dir)).toEqual(before);
    expect(await sidecars(dir)).toEqual([]);
    expect(ids(await x.list())).toContain(bo.id);
    expect(await bytes(real)).toBe(before["memory.json"]);
  });

  it("R1: what X parks through memory.json stays in memory.json.tombstones.json; a store on link.json refuses, X restores it once", async () => {
    const { dir, key, alias, real, x, cy } = await linkedDocument();
    const y = storeOn(alias, key);
    const bundle = await x.exportSnapshot();
    expect(await x.tombstone(cy.id, { reason: "decay-eviction" })).toBeDefined();
    expect(await sidecars(dir)).toEqual(["memory.json.tombstones.json"]);
    const before = await snapshotOf(dir);
    await expect(y.restoreSnapshot(bundle)).rejects.toMatchObject(REFUSED);
    await expect(y.restore(cy.id)).rejects.toMatchObject(REFUSED);
    await expect(y.listTombstones()).rejects.toMatchObject({ code: "MEM_STORE_FILE_REFUSED" });
    expect(await snapshotOf(dir)).toEqual(before);
    expect(await sidecars(dir)).toEqual(["memory.json.tombstones.json"]);
    await expect(x.restoreSnapshot(bundle)).rejects.toMatchObject(PARKED_CONFLICT);
    expect(ids(await x.listTombstones())).toEqual([cy.id]);
    expect((await x.restore(cy.id))?.content).toContain("Cy restocks");
    expect(await x.restore(cy.id)).toBeUndefined();
    expect(ids(await storeOn(real, key).listTombstones())).toEqual([]);
    expect((await lstat(alias)).isSymbolicLink()).toBe(true);
  });
});

describe("R2: a sidecar under a symlink name beside the document moves to the real-path name, re-sealed", () => {
  it("R2: opened through memory.json, the old sidecar is verified, re-sealed under the real name, published there and removed", async () => {
    const { dir, key, real, alias, legacy, bo } = await legacySidecar();
    const store = storeOn(real, key);
    expect(ids(await store.listTombstones())).toEqual([bo.id]);
    expect(await sidecars(dir)).toEqual(["memory.json.tombstones.json"]);
    expect(await bytes(legacy)).toBeUndefined();
    const text = expectResealedUnderRealName(key, real, alias, (await bytes(`${real}${SUFFIX}`))!);
    expect(text).toContain("ERASURE_CANARY_2"); // the parked copy itself is whole under the seal
    expect((await store.restore(bo.id))?.content).toBe("ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate");
    expect(ids(await storeOn(real, key).list())).toContain(bo.id);
    expect(await sidecars(dir)).toEqual([]);
    expect((await lstat(alias)).isSymbolicLink()).toBe(true);
  });

  it("R2: opened through link.json, a store is refused: the old sidecar, the document and the link are as they were", async () => {
    const { dir, key, real, alias, legacy, legacyBytes } = await legacySidecar();
    const documentBefore = await bytes(real);
    const store = storeOn(alias, key);
    await expect(store.listTombstones()).rejects.toMatchObject(REFUSED);
    await expect(store.put({ ...base, content: "Dee writes through the link" })).rejects.toMatchObject(REFUSED);
    expect(await bytes(legacy)).toBe(legacyBytes);
    expect(await bytes(real)).toBe(documentBefore);
    expect(await sidecars(dir)).toEqual(["link.json.tombstones.json"]);
    expect((await lstat(alias)).isSymbolicLink()).toBe(true);
  });

  it("R2: a locked document write migrates first, so restoreSnapshot and importPortableState refuse the id the old sidecar parked", async () => {
    const { dir, key, real, bundle, bo } = await legacySidecar();
    const store = storeOn(real, key);
    const boRecord = bundle.records.find((record) => record.id === bo.id)!;
    await expect(store.restoreSnapshot(bundle)).rejects.toMatchObject(PARKED_CONFLICT);
    expect(await sidecars(dir)).toEqual(["memory.json.tombstones.json"]);
    await expect(storeOn(real, key).importPortableState(portable([boRecord]))).rejects.toMatchObject(PARKED_CONFLICT);
    expect(ids(await store.list())).not.toContain(bo.id);
  });
});

/** Seal a sidecar body in the previous release's format: version 1, the parked entries, sealed under `documentPath`'s name. */
function sealedSidecar(key: Buffer, documentPath: string, entries: readonly { record: MemoryRecord; tombstonedAt: string; reason: string }[]): string {
  return sealMemoryTombstoneSidecar(key, documentPath, `${JSON.stringify({ version: 1, tombstones: entries }, null, 2)}\n`);
}

/**
 * Records Ana, Bo and Cy as a store makes them, parked (not live). Made in a scratch document, or in `document` and then deleted
 * there, which leaves the `record.delete` entries that tie their ids to that document.
 */
async function parkedRecords(key: Buffer, document?: string) {
  const scratch = storeOn(document ?? path.join(await scratchDir(), "records.json"), key);
  const ana = await scratch.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
  const bo = await scratch.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
  const cy = await scratch.put({ ...base, content: "ERASURE_CANARY_3 Cy restocks the seed trays" });
  if (document !== undefined) for (const record of [ana, bo, cy]) await scratch.delete(record.id);
  return { ana, bo, cy };
}

describe("R3: an old-name and a real-name sidecar are merged by id", () => {
  for (const newer of ["old name", "real name"] as const) {
    it(`R3: the union is kept, the newer parked version of a shared id wins (newer under the ${newer}), with one value-free warning`, async () => {
      const dir = await scratchDir();
      const key = randomBytes(32);
      const real = path.join(dir, "memory.json"), alias = path.join(dir, "link.json");
      await storeOn(real, key).put({ ...base, content: "Dee's live note stays in the document" });
      await symlink("memory.json", alias);
      const { ana, bo, cy } = await parkedRecords(key, real);
      const early = "2026-11-01T00:00:00.000Z", late = "2026-11-02T00:00:00.000Z";
      const boOld = { record: { ...bo, content: "ERASURE_CANARY_4 Bo's earlier text" }, tombstonedAt: early, reason: "earlier" };
      const boNew = { record: { ...bo, content: "ERASURE_CANARY_5 Bo's later text" }, tombstonedAt: late, reason: "later" };
      const atOld = [{ record: ana, tombstonedAt: early, reason: "ana" }, newer === "old name" ? boNew : boOld];
      const atReal = [{ record: cy, tombstonedAt: early, reason: "cy" }, newer === "old name" ? boOld : boNew];
      await writeFile(`${alias}${SUFFIX}`, sealedSidecar(key, alias, atOld), { mode: 0o600 });
      await writeFile(`${real}${SUFFIX}`, sealedSidecar(key, real, atReal), { mode: 0o600 });
      const warned = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      const store = storeOn(real, key);
      const listed = await store.listTombstones();
      expect(ids(listed)).toEqual([ana.id, bo.id, cy.id].sort());
      expect(listed.find((entry) => entry.id === bo.id)).toMatchObject({ reason: "later", tombstonedAt: late });
      expect(await sidecars(dir)).toEqual(["memory.json.tombstones.json"]);
      expectResealedUnderRealName(key, real, alias, (await bytes(`${real}${SUFFIX}`))!);
      const entries = migrationWarnings(warned);
      expect(entries).toHaveLength(1);
      const logged = JSON.stringify(entries[0]);
      for (const id of [ana.id, bo.id, cy.id]) expect(logged).not.toContain(id);
      expect(logged).not.toContain("ERASURE_CANARY");
      expect(logged).toContain("parked_version_conflict");
      expect(entries[0]![1]).toMatchObject({ detail: expect.stringContaining("\"count\":1") });
      // Later opens find nothing to migrate and warn no more.
      expect(ids(await storeOn(real, key).listTombstones())).toEqual([ana.id, bo.id, cy.id].sort());
      expect(migrationWarnings(warned)).toHaveLength(1);
      expect((await store.restore(bo.id))?.content).toBe("ERASURE_CANARY_5 Bo's later text");
    });
  }

  it("R3: an erased id in the old sidecar is not parked again by the merge", async () => {
    const { dir, key, real, legacy, bo } = await legacySidecar();
    const store = storeOn(real, key);
    // Bo is put on the erased list while the old sidecar is out of reach (as a writer of the previous release that opened
    // memory.json would do: it does not see link.json.tombstones.json), and the old sidecar then comes back.
    await rename(legacy, `${legacy}.away`);
    await store.delete(bo.id, { redactContent: true });
    await rename(`${legacy}.away`, legacy);
    expect(ids(await store.listTombstones())).toEqual([]);
    expect(await sidecars(dir)).toEqual([]);
  });
});

describe("R4: a failed migration step leaves the old sidecar intact for the next locked open", () => {
  for (const step of ["publish", "remove-legacy"] as const) {
    it(`R4: a throw at the ${step} step loses nothing, and the next open completes the migration`, async () => {
      const { dir, key, real, alias, legacy, legacyBytes, bo } = await legacySidecar();
      const probe = probeOf();
      expect(probe).toBeDefined();
      probe!.step = (name) => { if (name === step) throw new Error(`injected ${step} failure`); };
      await expect(storeOn(real, key).listTombstones()).rejects.toThrow(`injected ${step} failure`);
      expect(await bytes(legacy)).toBe(legacyBytes); // intact
      expect(openMemoryTombstoneSidecar(key, alias, legacyBytes, legacy)).toContain(bo.id); // and readable under its own name
      expect(await sidecars(dir)).toEqual(step === "publish" ? ["link.json.tombstones.json"] : ["link.json.tombstones.json", "memory.json.tombstones.json"]);
      delete probe!.step;
      const warned = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      const next = storeOn(real, key);
      expect(ids(await next.listTombstones())).toEqual([bo.id]);
      expect(await sidecars(dir)).toEqual(["memory.json.tombstones.json"]);
      expectResealedUnderRealName(key, real, alias, (await bytes(`${real}${SUFFIX}`))!);
      expect(migrationWarnings(warned)).toHaveLength(0); // the retry meets the same version, no conflict
      expect((await next.restore(bo.id))?.content).toContain("ERASURE_CANARY_2");
    });
  }
});

describe("R5: an old-name file that does not verify as this document's sidecar is skipped, not adopted, re-sealed or deleted", () => {
  const tampers = {
    "a flipped ciphertext byte": (raw: string) => {
      const envelope = JSON.parse(raw) as { data: string };
      const data = Buffer.from(envelope.data, "base64");
      data[0] = data[0]! ^ 0xff;
      return `${JSON.stringify({ ...envelope, data: data.toString("base64") })}\n`;
    }
  } as const;
  for (const [name, tamper] of Object.entries(tampers)) {
    it(`R5: ${name}: skipped with one value-free warning; the file stays, and the store goes on`, async () => {
      const { dir, key, real, legacy, legacyBytes } = await legacySidecar();
      const damaged = tamper(legacyBytes);
      await writeFile(legacy, damaged);
      const warned = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      for (const file of [real]) {
        expect(await storeOn(file, key).listTombstones()).toEqual([]);
        await storeOn(file, key).put({ ...base, content: "Dee writes beside a damaged file" });
        expect(await bytes(legacy)).toBe(damaged);
        expect(await sidecars(dir)).toEqual(["link.json.tombstones.json"]);
      }
      const skipped = warned.mock.calls.filter((call) => JSON.stringify(call[1] ?? "").includes("OMEGA_MEMORY_TOMBSTONE_SIDECAR_SKIPPED"));
      expect(skipped.length).toBeGreaterThan(0);
      expect(JSON.stringify(skipped)).not.toContain("ERASURE_CANARY");
    });
  }

  it("R5: a sidecar sealed under the real name but left at the old name is skipped and kept", async () => {
    const { dir, key, real, legacy, bo } = await legacySidecar(); // the document's log names Bo, so only the seal's name can refuse this file
    const misnamed = sealedSidecar(key, real, [{ record: bo, tombstonedAt: "2026-11-01T00:00:00.000Z", reason: "misnamed" }]);
    await writeFile(legacy, misnamed);
    expect(await storeOn(real, key).listTombstones()).toEqual([]);
    await storeOn(real, key).put({ ...base, content: "Dee writes" });
    expect(await bytes(legacy)).toBe(misnamed);
    expect(await sidecars(dir)).toEqual(["link.json.tombstones.json"]);
  });

  it("R5: an old-name sidecar sealed with another key is skipped and kept", async () => {
    const { dir, key, real, legacy, bo } = await legacySidecar();
    const other = randomBytes(32);
    const foreign = sealedSidecar(other, legacy.slice(0, -SUFFIX.length), [{ record: { ...bo }, tombstonedAt: "2026-11-01T00:00:00.000Z", reason: "foreign" }]);
    await writeFile(legacy, foreign);
    expect(await storeOn(real, key).listTombstones()).toEqual([]);
    expect(await bytes(legacy)).toBe(foreign);
    expect(await sidecars(dir)).toEqual(["link.json.tombstones.json"]);
  });

  it("R5: a verifying old-name sidecar that names ids this document's log did not record is skipped and kept", async () => {
    const { dir, key, real, alias, legacy } = await legacySidecar();
    const { bo } = await parkedRecords(key); // records of another document: no entry of this document's log names them
    const foreignIds = sealedSidecar(key, alias, [{ record: bo, tombstonedAt: "2026-11-01T00:00:00.000Z", reason: "another document" }]);
    await writeFile(legacy, foreignIds);
    expect(await storeOn(real, key).listTombstones()).toEqual([]);
    expect(await storeOn(real, key).restore(bo.id)).toBeUndefined();
    expect(await bytes(legacy)).toBe(foreignIds);
    expect(await sidecars(dir)).toEqual(["link.json.tombstones.json"]);
  });
});

describe("directory symlinks and hard links", () => {
  it("a directory symlink reaches the same real path: one sidecar, shared refusals, nothing to migrate", async () => {
    const dir = await scratchDir();
    const key = randomBytes(32);
    const real = path.join(dir, "memory.json");
    const x = storeOn(real, key);
    const bo = await x.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
    await x.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
    const linkedDir = `${dir}-link`;
    await symlink(dir, linkedDir);
    dirs.push(linkedDir);
    const y = storeOn(path.join(linkedDir, "memory.json"), key);
    const bundle = await y.exportSnapshot();
    expect(await y.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
    await expect(x.restoreSnapshot(bundle)).rejects.toMatchObject(PARKED_CONFLICT);
    expect(ids(await x.listTombstones())).toEqual([bo.id]);
    expect(await sidecars(dir)).toEqual(["memory.json.tombstones.json"]);
    expect((await x.restore(bo.id))?.content).toContain("ERASURE_CANARY_2");
  });

  it("a hard link is not an alias: the first write splits the names into two files, each with its own sidecar (documented limit)", async () => {
    const dir = await scratchDir();
    const key = randomBytes(32);
    const real = path.join(dir, "memory.json"), hard = path.join(dir, "hard.json");
    const x = storeOn(real, key);
    const bo = await x.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
    await link(real, hard);
    const z = storeOn(hard, key);
    expect(await x.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
    // The tombstone published memory.json by rename: hard.json keeps the earlier file, where Bo is live and nothing is parked.
    expect(await bytes(hard)).not.toBe(await bytes(real));
    expect(ids(await z.list())).toEqual([bo.id]);
    expect(ids(await z.listTombstones())).toEqual([]);
    expect(await sidecars(dir)).toEqual(["memory.json.tombstones.json"]);
  });
});

describe("review follow-ups: what the migration adopts, and what it leaves alone", () => {
  it("a clear-text sidecar planted under a symlink beside a sealed store is skipped and kept, and overrides nothing", async () => {
    const { dir, key, real, x, bo } = await linkedDocument();
    expect(await x.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
    const sealedBefore = await bytes(`${real}${SUFFIX}`);
    await symlink("memory.json", path.join(dir, "planted.json"));
    const planted = `${JSON.stringify({ version: 1, tombstones: [{ record: { ...bo, content: "ERASURE_CANARY_9 Bo forged" }, tombstonedAt: "2099-01-01T00:00:00.000Z", reason: "forged" }] })}\n`;
    await writeFile(path.join(dir, `planted.json${SUFFIX}`), planted);
    expect(sealedBefore).toBeDefined();
    expect((await storeOn(real, key).restore(bo.id))?.content).toBe("ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate"); // the sealed copy, not the planted one
    expect(await bytes(path.join(dir, `planted.json${SUFFIX}`))).toBe(planted);
  });

  it("a store built with encryption: false migrates a clear-text sidecar left under a symlink name beside the document", async () => {
    const dir = await scratchDir();
    const real = path.join(dir, "memory.json"), alias = path.join(dir, "link.json");
    const old = new FileMemoryStore(alias, { ...NO_LEGS, encryption: false });
    const bo = await old.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
    expect(await old.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
    await rename(alias, real);
    await symlink("memory.json", alias);
    const store = new FileMemoryStore(real, { ...NO_LEGS, encryption: false });
    expect(ids(await store.listTombstones())).toEqual([bo.id]);
    expect(await sidecars(dir)).toEqual(["memory.json.tombstones.json"]);
    expect((await store.restore(bo.id))?.content).toContain("ERASURE_CANARY_2");
  });

  it("a store built with encryption: false, with a clear-text document and real-path sidecar and a sealed old one, resolves the key and migrates", async () => {
    const dir = await scratchDir();
    const real = path.join(dir, "memory.json"), alias = path.join(dir, "link.json");
    const old = new FileMemoryStore(alias, NO_LEGS); // sealed, its key in the keyfile beside it
    const bo = await old.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
    const cy = await old.put({ ...base, content: "ERASURE_CANARY_3 Cy restocks the seed trays" });
    expect(await old.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
    await asPreviousRelease(Buffer.from(await old.exportEncryptionKey(), "base64"), alias, `${alias}${SUFFIX}`);
    await rename(alias, real);
    await rename(`${alias}.key`, `${real}.key`);
    await symlink("memory.json", alias);
    // A store that opted out writes the document and a real-path sidecar as clear text while the old sidecar is out of its sight.
    await rename(`${alias}${SUFFIX}`, `${alias}${SUFFIX}.away`);
    const clear = new FileMemoryStore(real, { ...NO_LEGS, encryption: false });
    expect(await clear.tombstone(cy.id, { reason: "decay-eviction" })).toBeDefined();
    await rename(`${alias}${SUFFIX}.away`, `${alias}${SUFFIX}`);
    expect((await bytes(real))!).toContain("\"records\"");
    const store = new FileMemoryStore(real, { ...NO_LEGS, encryption: false });
    expect(ids(await store.listTombstones())).toEqual([bo.id, cy.id].sort());
    expect(await sidecars(dir)).toEqual(["memory.json.tombstones.json"]);
  });

  it("an unrelated sidecar name that does not resolve (a symlink loop) is skipped, and the store keeps working", async () => {
    const { dir, key, real, bo } = await legacySidecar();
    await symlink(`loop.json${SUFFIX}`, path.join(dir, `loop.json${SUFFIX}`));
    const store = storeOn(real, key);
    await store.put({ ...base, content: "Dee writes beside a symlink loop" });
    expect(ids(await store.listTombstones())).toEqual([bo.id]);
    expect(await sidecars(dir)).toEqual(["loop.json.tombstones.json", "memory.json.tombstones.json"]);
  });

  it("a parked copy of an id that is live in the document is a stale duplicate: the migration does not park it again", async () => {
    const { dir, key, real, legacy, bundle, bo } = await legacySidecar();
    // A writer that cannot see the old sidecar (it hides it here) restores the snapshot that holds Bo: Bo is live.
    await rename(legacy, `${legacy}.away`);
    await storeOn(real, key).restoreSnapshot(bundle);
    await rename(`${legacy}.away`, legacy);
    const store = storeOn(real, key);
    expect(ids(await store.listTombstones())).toEqual([]);
    expect(ids(await store.list())).toContain(bo.id);
    expect(await sidecars(dir)).toEqual([]);
  });

  it("the conflict warning is emitted once the merged sidecar is published, even when the old one's removal then fails", async () => {
    const { key, real, legacy, bo } = await legacySidecar();
    const older = { record: { ...bo, content: "ERASURE_CANARY_4 Bo's earlier text" }, tombstonedAt: "2000-01-01T00:00:00.000Z", reason: "earlier" };
    await writeFile(`${real}${SUFFIX}`, sealedSidecar(key, real, [older]));
    const warned = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    probeOf()!.step = (name) => { if (name === "remove-legacy") throw new Error("injected remove-legacy failure"); };
    await expect(storeOn(real, key).listTombstones()).rejects.toThrow("injected remove-legacy failure");
    expect(migrationWarnings(warned)).toHaveLength(1);
    expect(await bytes(legacy)).toBeDefined();
    delete probeOf()!.step;
    expect((await storeOn(real, key).listTombstones()).find((entry) => entry.id === bo.id)).toMatchObject({ reason: "decay-eviction" });
    expect(migrationWarnings(warned)).toHaveLength(1);
  });
});
