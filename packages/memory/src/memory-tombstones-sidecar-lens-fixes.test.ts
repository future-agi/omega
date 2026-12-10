/**
 * Independent lens findings on the realpath-named tombstone sidecar and its migration (F1-F5, F7, F9).
 *
 * A store resolves its root (the directory that holds its document path) once, in the constructor; the root or a parent above it may be a symlink. A symlink at
 * the document name is refused: a write rejects with StoreFileRefusedError (code MEM_STORE_FILE_REFUSED), a read of the document through it rejects too, and
 * nothing is written to the link target. The cases that open a store do so through the real document path; link.json, where it appears, is a symlink left beside
 * the document (the name an earlier release gave a sidecar), and a store opened through it is refused.
 *
 * Each case runs against real files and real symlinks. Synthetic records (Ana, Bo, Cy; Y1, Y2 in a second document); canaries
 * ERASURE_CANARY_<n>. A second document (other.json) shares the key with the first, the worst case for cross-document mix-ups.
 *
 * F1  The document's real path is resolved once inside the lock: a link retargeted between two steps does not move a write.
 * F2  A sidecar names its document by an identity that survives a move; a sibling the scan finds is adopted only when this
 *     document's own log corroborates it. A symlink retargeted at another document is refused, and no store adopts the sidecar through it.
 * F3  A sealed sidecar holding a stale erased copy is not rewritten in another posture, and a migration does not publish one.
 * F4  A foreign file named <symlink>.tombstones.json is not a sidecar: it is skipped, not read as one, and not removed.
 * F5  A clear-text legacy sidecar beside a sealed store is migrated; an unremovable temp beside a legacy name blocks no write.
 * F7  forgetErasedIds repairs the parked copies of erased ids first.
 * F9  A sidecar entry whose time does not parse is skipped.
 */
import { randomBytes } from "node:crypto";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as tombstones from "./stores/memory-tombstones.js";
import { openMemoryTombstoneSidecar, sealMemoryTombstoneSidecar, sealedMemoryFileDocumentId } from "./stores/memory-file-encryption.js";
import { FileMemoryStore } from "./stores/memory.js";
import type { MemoryRecord } from "./stores/memory.js";
import { StoreFileRefusedError } from "./store-file-write.js";

const NO_LEGS = { embedder: null } as const;
const base = { scope: "workspace" as const, workspaceId: "w", kind: "working" as const, tags: [], importance: 0.5 };
const SUFFIX = ".tombstones.json";
type StepProbe = { step?: (name: string) => void };
const migrationProbe = (): StepProbe => (tombstones as unknown as { memoryTombstoneSidecarMigrationProbe: StepProbe }).memoryTombstoneSidecarMigrationProbe;
const eraseProbe = (): { step?: (name: string, id: string) => void } => (tombstones as unknown as { memoryEraseStepProbe: { step?: (name: string, id: string) => void } }).memoryEraseStepProbe;
const dirs: string[] = [];
afterEach(async () => {
  delete migrationProbe().step;
  delete eraseProbe().step;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sidecar-lens-"));
  dirs.push(dir);
  return dir;
}
const bytes = async (file: string): Promise<string | undefined> => readFile(file, "utf8").then((text) => text, () => undefined);
const ids = (entries: readonly { readonly id: string }[]) => entries.map((entry) => entry.id).sort();
const storeOn = (file: string, key: Buffer | false) => new FileMemoryStore(file, { ...NO_LEGS, ...(key === false ? { encryption: false } : { encryption: { key } }) });
const swap = (alias: string, target: string): void => { rmSync(alias, { force: true }); symlinkSync(target, alias); };
const sealedSidecar = (key: Buffer, documentPath: string, entries: readonly { record: MemoryRecord; tombstonedAt: string; reason: string }[]): string =>
  sealMemoryTombstoneSidecar(key, documentPath, `${JSON.stringify({ version: 1, tombstones: entries }, null, 2)}\n`);

/**
 * A sidecar as the previous release leaves it for a store opened through link.json: Bo parked at link.json.tombstones.json, sealed
 * under the name link.json (clear text when `key` is false); the document is then renamed to memory.json and link.json made a
 * symlink to it. Ana and Cy stay live.
 */
async function legacyFixture(key: Buffer | false = randomBytes(32)) {
  const dir = await scratchDir();
  const real = path.join(dir, "memory.json"), alias = path.join(dir, "link.json");
  const old = storeOn(alias, key);
  const ana = await old.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
  const bo = await old.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
  const cy = await old.put({ ...base, content: "ERASURE_CANARY_3 Cy restocks the seed trays" });
  expect(await old.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
  await rename(alias, real);
  await symlink("memory.json", alias);
  const legacy = `${alias}${SUFFIX}`;
  const legacyBytes = (await bytes(legacy))!;
  expect(legacyBytes).toBeDefined();
  return { dir, key, real, alias, legacy, legacyBytes, ana, bo, cy };
}

/** A second document, other.json, with its own parked record (Y2), under the same key. */
async function otherDocument(dir: string, key: Buffer | false) {
  const other = path.join(dir, "other.json");
  const y = storeOn(other, key);
  const y1 = await y.put({ ...base, content: "ERASURE_CANARY_7 Y1 stacks the pots" });
  const y2 = await y.put({ ...base, content: "ERASURE_CANARY_8 Y2 labels the bulbs" });
  expect(await y.tombstone(y2.id, { reason: "decay-eviction" })).toBeDefined();
  return { other, y1, y2, sidecarBytes: (await bytes(`${other}${SUFFIX}`))! };
}

describe("F1: the real path is resolved once, inside the lock", () => {
  it("F1: link.json retargeted at the migration publish writes nothing into other.json's sidecar, and Bo stays recoverable through memory.json", async () => {
    const { dir, key, real, alias, bo } = await legacyFixture();
    const { other, sidecarBytes } = await otherDocument(dir, key);
    migrationProbe().step = (name) => { if (name === "publish") swap(alias, "other.json"); };
    await storeOn(alias, key).listTombstones().catch(() => undefined);
    delete migrationProbe().step;
    swap(alias, "memory.json");
    expect(await bytes(`${other}${SUFFIX}`)).toBe(sidecarBytes);
    expect((await storeOn(real, key).restore(bo.id))?.content).toContain("ERASURE_CANARY_2");
  });

  it("F1: a retarget at any read of the opened path (every step of a migration and a write) leaves other.json's sidecar and records as they were, and loses no parked record of memory.json", async () => {
    for (let n = 1; n <= 30; n += 1) {
      const { dir, key, real, alias, bo } = await legacyFixture();
      const { other, y1, y2, sidecarBytes } = await otherDocument(dir, key);
      const store = storeOn(alias, key);
      let reads = 0;
      Object.defineProperty(store, "filePath", { configurable: true, get() { reads += 1; if (reads === n) swap(alias, "other.json"); return alias; } });
      await store.listTombstones().catch(() => undefined);
      await store.put({ ...base, content: `ERASURE_CANARY_5 Dee writes at read ${n}` }).catch(() => undefined);
      swap(alias, "memory.json");
      const why = `retarget at read ${n}`;
      expect(await bytes(`${other}${SUFFIX}`), why).toBe(sidecarBytes);
      const y = storeOn(other, key);
      expect(ids(await y.listTombstones()), why).toEqual([y2.id]);
      expect((await y.list()).every((record) => !record.content.includes("ERASURE_CANARY_2")), why).toBe(true);
      expect((await y.list()).map((record) => record.id), why).toContain(y1.id);
      expect((await storeOn(real, key).restore(bo.id))?.content, why).toContain("ERASURE_CANARY_2");
    }
  }, 120_000);
});

describe("F2: a sidecar belongs to one document", () => {
  for (const form of ["bound to X's identity", "in the previous release's form (bound to the name link.json)"] as const) {
    it(`F2: a sidecar written for document X under link.json, ${form}, is not adopted by Y, and a store opened through link.json as a symlink at Y is refused (shared key)`, async () => {
      const dir = await scratchDir();
      const key = randomBytes(32);
      const alias = path.join(dir, "link.json");
      const x = storeOn(alias, key); // a real file named link.json: X
      const bo = await x.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
      expect(await x.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
      const legacy = `${alias}${SUFFIX}`;
      if (form !== "bound to X's identity") {
        const text = openMemoryTombstoneSidecar(key, alias, (await bytes(legacy))!, legacy, sealedMemoryFileDocumentId((await bytes(alias))!));
        await writeFile(legacy, sealMemoryTombstoneSidecar(key, alias, text), { mode: 0o600 });
      }
      const legacyBytes = (await bytes(legacy))!;
      await rename(alias, path.join(dir, "x-doc.json"));
      const { other } = await otherDocument(dir, key);
      await rm(`${other}${SUFFIX}`);
      await symlink("other.json", alias); // link.json is a symlink at Y, left beside it
      const y = storeOn(other, key);
      expect(ids(await y.listTombstones().catch(() => [])), other).toEqual([]);
      expect(await y.restore(bo.id).catch(() => undefined), other).toBeUndefined();
      expect((await y.list()).every((record) => !record.content.includes("ERASURE_CANARY_2")), other).toBe(true);
      const through = storeOn(alias, key); // a store opened through the symlink is refused, so it adopts nothing
      await expect(through.listTombstones(), "a read through the link is refused").rejects.toThrow(StoreFileRefusedError);
      await expect(through.restore(bo.id), "a restore through the link is refused").rejects.toThrow(StoreFileRefusedError);
      expect((await lstat(alias)).isSymbolicLink(), "the link is still a link").toBe(true);
      expect(await bytes(legacy)).toBe(legacyBytes);
    });
  }

  it("F2: a sealed sidecar copied beside another document of the same file name and key does not open there", async () => {
    const key = randomBytes(32);
    const one = path.join(await scratchDir(), "memory.json"), two = path.join(await scratchDir(), "memory.json");
    const a = storeOn(one, key);
    const bo = await a.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
    expect(await a.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
    const b = storeOn(two, key);
    await b.put({ ...base, content: "ERASURE_CANARY_6 Eli mends the hose" });
    await copyFile(`${one}${SUFFIX}`, `${two}${SUFFIX}`);
    const listed = await storeOn(two, key).listTombstones().then((entries) => ids(entries), () => "refused");
    expect(listed === "refused" || (Array.isArray(listed) && listed.length === 0)).toBe(true);
    expect(await storeOn(two, key).restore(bo.id).catch(() => undefined)).toBeUndefined();
  });
});

describe("F3: no erased or live-duplicate copy is rewritten in a new posture", () => {
  it("F3: a clear-text store's plain put after a failed erase leaves no clear copy of the erased record", async () => {
    const dir = await scratchDir();
    const real = path.join(dir, "memory.json");
    const x = new FileMemoryStore(real, NO_LEGS); // sealed, its key in the keyfile beside it
    await x.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
    const bo = await x.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
    expect(await x.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
    eraseProbe().step = (name) => { if (name === "parked-copy") throw new Error("injected parked-copy failure"); };
    await expect(x.delete(bo.id, { redactContent: true })).rejects.toThrow("injected parked-copy failure");
    delete eraseProbe().step;
    const clear = new FileMemoryStore(real, { ...NO_LEGS, encryption: false });
    await clear.put({ ...base, content: "ERASURE_CANARY_4 Dee writes through a store that opted out" });
    for (const name of await readdir(dir)) expect(await readFile(path.join(dir, name), "utf8"), name).not.toContain("ERASURE_CANARY_2");
  });

  it("F3: a migration does not publish a sidecar that holds an erased copy, even when the removal of the legacy one then fails", async () => {
    const { dir, real, legacy, bo } = await legacyFixture(false);
    const store = storeOn(real, false);
    await rename(legacy, `${legacy}.away`); // a writer that cannot see the old sidecar erases Bo
    await store.delete(bo.id, { redactContent: true });
    await rename(`${legacy}.away`, legacy);
    migrationProbe().step = (name) => { if (name === "remove-legacy") throw new Error("injected remove-legacy failure"); };
    await expect(storeOn(real, false).listTombstones()).rejects.toThrow("injected remove-legacy failure");
    delete migrationProbe().step;
    expect(await bytes(`${real}${SUFFIX}`) ?? "").not.toContain("ERASURE_CANARY_2");
    expect(await readdir(dir)).toContain("link.json.tombstones.json");
  });
});

describe("F4: a foreign file named <symlink>.tombstones.json is not a sidecar", () => {
  it("F4: a clear store's plain put leaves a foreign clear document of that name as it was", async () => {
    const dir = await scratchDir();
    const real = path.join(dir, "memory.json"), alias = path.join(dir, "link.json");
    const x = storeOn(real, false);
    await x.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
    await symlink("memory.json", alias);
    const foreign = `${alias}${SUFFIX}`;
    await storeOn(foreign, false).put({ ...base, content: "ERASURE_CANARY_6 Eli keeps his own store" });
    const before = (await bytes(foreign))!;
    await x.put({ ...base, content: "ERASURE_CANARY_4 Dee writes" });
    await storeOn(real, false).listTombstones();
    expect(await bytes(foreign)).toBe(before);
  });

  for (const other of ["the same key", "another key"] as const) {
    it(`F4: a sealed store's locked writes go on beside a foreign sealed document of that name (${other}), which stays as it was`, async () => {
      const dir = await scratchDir();
      const key = randomBytes(32);
      const real = path.join(dir, "memory.json"), alias = path.join(dir, "link.json");
      const x = storeOn(real, key);
      await x.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
      await symlink("memory.json", alias);
      const foreign = `${alias}${SUFFIX}`;
      await storeOn(foreign, other === "the same key" ? key : randomBytes(32)).put({ ...base, content: "ERASURE_CANARY_6 Eli keeps his own store" });
      const before = (await bytes(foreign))!;
      await x.put({ ...base, content: "ERASURE_CANARY_4 Dee writes" });
      await storeOn(real, key).listTombstones();
      expect(await bytes(foreign)).toBe(before);
    });
  }
});

describe("F5: a clear-text legacy sidecar and an unremovable temp do not block a sealed store", () => {
  it("F5: a clear-text legacy sidecar this document's own log corroborates is sealed under the real name, and a plain write goes on", async () => {
    const { dir, real, legacy, bo } = await legacyFixture(false); // a clear store parked Bo
    const key = randomBytes(32);
    const sealed = new FileMemoryStore(real, { ...NO_LEGS, encryption: { key }, migratePlaintext: true });
    await sealed.put({ ...base, content: "ERASURE_CANARY_4 Dee writes" });
    expect(await bytes(legacy)).toBeUndefined();
    expect(await readdir(dir)).toContain("memory.json.tombstones.json");
    expect(await bytes(`${real}${SUFFIX}`) ?? "").not.toContain("ERASURE_CANARY");
    const through = new FileMemoryStore(real, { ...NO_LEGS, encryption: { key } });
    expect(ids(await through.listTombstones())).toEqual([bo.id]);
    expect((await through.restore(bo.id))?.content).toContain("ERASURE_CANARY_2");
  });

  it("F5: a temp beside a legacy name that cannot be removed blocks no write", async () => {
    const { dir, key, real } = await legacyFixture();
    await rm(path.join(dir, `link.json${SUFFIX}`));
    await mkdir(path.join(dir, `link.json${SUFFIX}.0123456789abcdef`)); // unlink of a directory fails
    await expect(storeOn(real, key).put({ ...base, content: "ERASURE_CANARY_4 Dee writes" })).resolves.toBeDefined();
  });
});

describe("F7: forgetErasedIds repairs first", () => {
  it("F7: an id un-listed after a failed erase does not bring its parked copy back as a restorable tombstone", async () => {
    const key = randomBytes(32);
    const real = path.join(await scratchDir(), "memory.json");
    const x = storeOn(real, key);
    await x.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
    const bo = await x.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
    expect(await x.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
    eraseProbe().step = (name) => { if (name === "parked-copy") throw new Error("injected parked-copy failure"); };
    await expect(x.delete(bo.id, { redactContent: true })).rejects.toThrow("injected parked-copy failure");
    delete eraseProbe().step;
    await storeOn(real, key).forgetErasedIds([bo.id]);
    expect(await storeOn(real, key).restore(bo.id).catch(() => undefined)).toBeUndefined();
  });
});

describe("F9: a sidecar entry whose time does not parse is skipped", () => {
  it("F9: listTombstones lists the readable entry and does not fail on the other", async () => {
    const key = randomBytes(32);
    const real = path.join(await scratchDir(), "memory.json");
    const x = storeOn(real, key);
    await x.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
    const bo = await x.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
    const cy = await x.put({ ...base, content: "ERASURE_CANARY_3 Cy restocks the seed trays" });
    await x.delete(bo.id);
    await x.delete(cy.id);
    await writeFile(`${real}${SUFFIX}`, sealedSidecar(key, real, [
      { record: bo, tombstonedAt: "not a time", reason: "garbled" },
      { record: cy, tombstonedAt: "2026-11-01T00:00:00.000Z", reason: "decay-eviction" }
    ]));
    expect(ids(await storeOn(real, key).listTombstones())).toEqual([cy.id]);
  });
});

describe("identity: what a sealed sidecar binds, and what keeps working", () => {
  it("a document's envelope carries one random identity that later writes keep, and the sidecar names it", async () => {
    const key = randomBytes(32);
    const real = path.join(await scratchDir(), "memory.json");
    const x = storeOn(real, key);
    await x.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
    const first = sealedMemoryFileDocumentId((await bytes(real))!);
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    const bo = await x.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
    expect(await x.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
    expect(sealedMemoryFileDocumentId((await bytes(real))!)).toBe(first);
    const sidecar = (await bytes(`${real}${SUFFIX}`))!;
    expect(sealedMemoryFileDocumentId(sidecar)).toBe(first);
    expect(sidecar).not.toContain("ERASURE_CANARY");
    expect(() => openMemoryTombstoneSidecar(key, real, sidecar, `${real}${SUFFIX}`)).toThrow(); // not without the identity
    expect(openMemoryTombstoneSidecar(key, real, sidecar, `${real}${SUFFIX}`, first)).toContain("ERASURE_CANARY_2");
  });

  it("a document moved to another name and directory with its sidecar keeps opening it", async () => {
    const key = randomBytes(32);
    const from = await scratchDir(), to = await scratchDir();
    const x = storeOn(path.join(from, "memory.json"), key);
    const bo = await x.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
    expect(await x.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
    await rename(path.join(from, "memory.json"), path.join(to, "moved.json"));
    await rename(path.join(from, `memory.json${SUFFIX}`), path.join(to, `moved.json${SUFFIX}`));
    const moved = storeOn(path.join(to, "moved.json"), key);
    expect(ids(await moved.listTombstones())).toEqual([bo.id]);
    expect((await moved.restore(bo.id))?.content).toContain("ERASURE_CANARY_2");
  });

  it("C3: a sidecar of the previous release at the real name is verified under its old associated data and re-sealed bound at the next locked write", async () => {
    const key = randomBytes(32);
    const real = path.join(await scratchDir(), "memory.json");
    const x = storeOn(real, key);
    await x.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
    const bo = await x.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
    await x.delete(bo.id);
    const previous = sealedSidecar(key, real, [{ record: bo, tombstonedAt: "2026-11-01T00:00:00.000Z", reason: "decay-eviction" }]);
    await writeFile(`${real}${SUFFIX}`, previous);
    expect(sealedMemoryFileDocumentId(previous)).toBeUndefined();
    expect(ids(await storeOn(real, key).listTombstones())).toEqual([bo.id]); // opens as it is
    await storeOn(real, key).put({ ...base, content: "ERASURE_CANARY_4 Dee writes" });
    const after = (await bytes(`${real}${SUFFIX}`))!;
    expect(sealedMemoryFileDocumentId(after)).toBe(sealedMemoryFileDocumentId((await bytes(real))!));
    expect(ids(await storeOn(real, key).listTombstones())).toEqual([bo.id]);
    expect((await storeOn(real, key).restore(bo.id))?.content).toContain("ERASURE_CANARY_2");
  });

  it("a sidecar bound to this document's identity is adopted under another name, which no log needs to corroborate", async () => {
    const { dir, key, real, legacy, bo } = await legacyFixture(); // the fixture's sidecar is bound: the store that wrote it was this release's
    expect(sealedMemoryFileDocumentId((await bytes(legacy))!)).toBeDefined();
    expect(ids(await storeOn(real, key).listTombstones())).toEqual([bo.id]);
    expect((await readdir(dir)).filter((name) => name.endsWith(SUFFIX))).toEqual(["memory.json.tombstones.json"]);
    expect(sealedMemoryFileDocumentId((await bytes(`${real}${SUFFIX}`))!)).toBe(sealedMemoryFileDocumentId((await bytes(real))!));
  });

  it("F4: a valid sidecar of another document under a name that resolves here is skipped, kept as it was, and blocks nothing", async () => {
    const { dir, key, real } = await legacyFixture();
    await rm(path.join(dir, `link.json${SUFFIX}`));
    const { other } = await otherDocument(dir, key);
    const foreign = path.join(dir, `link.json${SUFFIX}`);
    await copyFile(`${other}${SUFFIX}`, foreign); // bound to other.json's identity, same key
    const before = (await bytes(foreign))!;
    const store = storeOn(real, key);
    expect(await store.listTombstones()).toEqual([]);
    await store.put({ ...base, content: "ERASURE_CANARY_4 Dee writes" });
    expect(await bytes(foreign)).toBe(before);
    expect((await readdir(dir)).filter((name) => name.endsWith(SUFFIX)).sort()).toEqual(["link.json.tombstones.json", "other.json.tombstones.json"]);
    expect(await bytes(`${real}${SUFFIX}`)).toBeUndefined();
  });
});

describe("review follow-ups: identity forgery, an unpublished identity, a repair that does not publish, a racing tombstone", () => {
  type Internals = { flush: (apply: () => void, options?: object) => Promise<void>; erased: Map<string, string>; cipher: { ensureDocumentId(): string } };

  it("an identity edited in a document's envelope fails authentication, so another document's sidecar cannot be made to open", async () => {
    const key = randomBytes(32);
    const a = path.join(await scratchDir(), "memory.json"), b = path.join(await scratchDir(), "memory.json");
    const xa = storeOn(a, key), xb = storeOn(b, key);
    await xa.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
    const boB = await xb.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
    expect(await xb.tombstone(boB.id, { reason: "decay-eviction" })).toBeDefined();
    const idB = sealedMemoryFileDocumentId((await bytes(b))!)!;
    const envelope = JSON.parse((await bytes(a))!) as Record<string, unknown>;
    writeFileSync(a, `${JSON.stringify({ ...envelope, documentId: idB })}\n`);
    await copyFile(`${b}${SUFFIX}`, `${a}${SUFFIX}`);
    await expect(storeOn(a, key).listTombstones()).rejects.toMatchObject({ name: "MemoryFileKeyError", code: "sealed_damaged" });
    await expect(storeOn(a, key).restore(boB.id)).rejects.toMatchObject({ code: "sealed_damaged" });
  });

  it("a sidecar is bound to the identity the document published, not to one a failed write left pending", async () => {
    const key = randomBytes(32);
    const real = path.join(await scratchDir(), "memory.json");
    const x = storeOn(real, key);
    await x.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
    const bo = await x.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
    const envelope = JSON.parse((await bytes(real))!) as Record<string, unknown>; // the document as an earlier release sealed it: no identity
    delete envelope["documentId"]; delete envelope["documentIdTag"];
    await writeFile(real, `${JSON.stringify(envelope)}\n`);
    const store = storeOn(real, key);
    await store.list();
    const internals = store as unknown as Internals;
    internals.cipher.ensureDocumentId(); // what a seal that failed to publish leaves behind
    const flush = internals.flush;
    internals.flush = function (apply, options) { // every locked write fails after its sidecar save: the tombstone's publish, and its rollback
      return flush.call(this, () => { apply(); throw new Error("injected publish failure"); }, options);
    };
    await expect(store.tombstone(bo.id, { reason: "decay-eviction" })).rejects.toThrow("injected publish failure");
    internals.flush = flush;
    // Whatever the sidecar holds is bound to an identity the document carries: a fresh store opens it and wedges on nothing.
    const fresh = storeOn(real, key);
    await expect(fresh.listTombstones()).resolves.toBeDefined();
    await fresh.put({ ...base, content: "ERASURE_CANARY_4 Dee writes" });
    const published = sealedMemoryFileDocumentId((await bytes(real))!);
    expect(published).toMatch(/^[0-9a-f]{32}$/);
    const sidecar = await bytes(`${real}${SUFFIX}`);
    if (sidecar !== undefined) expect(sealedMemoryFileDocumentId(sidecar)).toBe(published);
  });

  it("a live copy of an erased id whose parked copy is gone is removed by the next locked open", async () => {
    const key = randomBytes(32);
    const real = path.join(await scratchDir(), "memory.json");
    const x = storeOn(real, key);
    const ana = await x.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
    const bo = await x.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
    await (x as unknown as Internals).flush(() => { (x as unknown as Internals).erased.set(bo.id, new Date().toISOString()); }); // listed and live: what a rewrite that did not publish leaves
    expect(ids(await x.list())).toContain(bo.id);
    await storeOn(real, key).listTombstones();
    const after = storeOn(real, key);
    expect(ids(await after.list())).toEqual([ana.id]);
    expect((await after.listOperations()).filter((op) => op.metadata?.op === "parked_copy_repair").map((op) => op.metadata?.reason)).toEqual(["erased"]);
    expect(await bytes(real)).not.toContain("ERASURE_CANARY_2");
  });

  it("a tombstone whose lock finds a clear-text sidecar planted after its pre-check parks the record once and loses nothing", async () => {
    const key = randomBytes(32);
    const real = path.join(await scratchDir(), "memory.json");
    const x = storeOn(real, key);
    await x.put({ ...base, content: "ERASURE_CANARY_1 Ana waters the ferns on Mondays" });
    const bo = await x.put({ ...base, content: "ERASURE_CANARY_2 Bo keeps the greenhouse key under the slate" });
    const cy = await x.put({ ...base, content: "ERASURE_CANARY_3 Cy restocks the seed trays" });
    await x.delete(cy.id);
    const store = storeOn(real, key);
    const internals = store as unknown as Internals;
    const flush = internals.flush;
    internals.flush = function (apply, options) {
      const planted = { version: 1, tombstones: [{ record: cy, tombstonedAt: "2026-11-01T00:00:00.000Z", reason: "planted after the pre-check" }] };
      writeFileSync(`${real}${SUFFIX}`, `${JSON.stringify(planted)}\n`);
      internals.flush = flush;
      return flush.call(this, apply, options);
    };
    expect(await store.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
    const after = storeOn(real, key);
    expect(ids(await after.listTombstones())).toEqual([bo.id, cy.id].sort());
    expect((await after.restore(bo.id))?.content).toContain("ERASURE_CANARY_2");
  });
});
