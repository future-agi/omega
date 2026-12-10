/**
 * The tombstone sidecar under the document's seal (fi-security ruling, Part 2 item 1).
 *
 * A sealed `FileMemoryStore` seals `<file>.tombstones.json` with the same key and envelope as the document: its own IV,
 * and associated data that binds the store (its key id), the document path and the purpose "tombstones", so a document
 * ciphertext does not open as the sidecar or the reverse. A clear-text sidecar found next to a sealed document is sealed in
 * place under the store's lock the first time the store opens it. A store opened with a new key re-seals the sidecar with it.
 */
import { createHash, randomBytes } from "node:crypto";
import { access, copyFile, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, MemoryFileKeyError, isSealedMemoryFile } from "./stores/memory.js";

const ERASURE_CANARY = "Ana parks the orchard ledger under the third oak";
const NO_LEGS = { embedder: null } as const;
const base = { scope: "workspace" as const, workspaceId: "w", tags: [], importance: 0.5, metadata: {} };
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function filePath(name = "memory.json"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sealed-sidecar-"));
  dirs.push(dir);
  return path.join(dir, name);
}
const sidecarOf = (file: string) => `${file}.tombstones.json`;
const keyIdOf = (key: Buffer) => createHash("sha256").update(key).digest("hex").slice(0, 16);

async function parkedStore(file: string, options: object = {}) {
  const store = new FileMemoryStore(file, { ...NO_LEGS, ...options });
  const record = await store.put({ ...base, content: `${ERASURE_CANARY} (parked)` });
  await store.put({ ...base, content: "Bo's live note stays in the document" });
  expect(await store.tombstone(record.id, { reason: "decay-eviction" })).toBeDefined();
  return { store, record };
}

describe("a sealed file store seals its tombstone sidecar", () => {
  it("the sealed sidecar holds no planted record text", async () => {
    const file = await filePath();
    const { store, record } = await parkedStore(file);
    const raw = await readFile(sidecarOf(file), "utf8");
    expect(raw).not.toContain(ERASURE_CANARY);
    expect(raw).not.toContain(record.id);
    expect(isSealedMemoryFile(raw)).toBe(true);
    // The parked record is still there for its owner: listed without content, restorable whole.
    expect((await new FileMemoryStore(file, NO_LEGS).listTombstones()).map((entry) => entry.id)).toEqual([record.id]);
    expect((await store.restore(record.id))?.content).toBe(`${ERASURE_CANARY} (parked)`);
  });

  it("an unsealed store keeps a clear-text sidecar", async () => {
    const file = await filePath();
    await parkedStore(file, { encryption: false });
    const raw = await readFile(sidecarOf(file), "utf8");
    expect(isSealedMemoryFile(raw)).toBe(false);
    expect(raw).toContain(ERASURE_CANARY);
  });

  it("a document ciphertext swapped in as the sidecar is refused", async () => {
    const file = await filePath();
    const { record } = await parkedStore(file);
    await copyFile(file, sidecarOf(file));
    const reopened = new FileMemoryStore(file, NO_LEGS);
    await expect(reopened.listTombstones()).rejects.toBeInstanceOf(MemoryFileKeyError);
    await expect(reopened.restore(record.id)).rejects.toMatchObject({ code: "sealed_damaged" });
  });

  it("a sidecar ciphertext swapped in as the document is refused", async () => {
    const file = await filePath();
    await parkedStore(file);
    await copyFile(sidecarOf(file), file);
    await expect(new FileMemoryStore(file, NO_LEGS).list()).rejects.toMatchObject({ name: "MemoryFileKeyError", code: "sealed_damaged" });
  });

  it("another document's sidecar sealed with the same key is refused", async () => {
    const key = randomBytes(32);
    const first = await filePath("ana.json");
    const second = await filePath("bo.json");
    await parkedStore(first, { encryption: { key } });
    await parkedStore(second, { encryption: { key } });
    await copyFile(sidecarOf(first), sidecarOf(second));
    await expect(new FileMemoryStore(second, { ...NO_LEGS, encryption: { key } }).listTombstones()).rejects.toMatchObject({ code: "sealed_damaged" });
  });

  it("a legacy clear-text sidecar next to a sealed document is sealed in place on first open", async () => {
    const file = await filePath();
    const { record } = await parkedStore(file, { encryption: false });
    const legacy = await readFile(sidecarOf(file), "utf8");
    // A sealed document beside the clear-text sidecar: the document is migrated once, the sidecar is sealed in place.
    const sealed = new FileMemoryStore(file, { ...NO_LEGS, migratePlaintext: true });
    await sealed.put({ ...base, content: "Cy's note seals the document" });
    expect(isSealedMemoryFile(await readFile(file, "utf8"))).toBe(true);
    await writeFile(sidecarOf(file), legacy, { mode: 0o600 });
    const reopened = new FileMemoryStore(file, NO_LEGS);
    expect((await reopened.listTombstones()).map((entry) => entry.id)).toEqual([record.id]);
    const raw = await readFile(sidecarOf(file), "utf8");
    expect(isSealedMemoryFile(raw)).toBe(true);
    expect(raw).not.toContain(ERASURE_CANARY);
    expect((await reopened.restore(record.id))?.content).toBe(`${ERASURE_CANARY} (parked)`);
  });

  it("a store opened with a new key re-seals the sidecar with it", async () => {
    const file = await filePath();
    const { record } = await parkedStore(file); // sealed with the keyfile beside the store
    const oldKey = Buffer.from((await readFile(`${file}.key`, "utf8")).trim(), "base64");
    // The seal-mode path a key change takes: open clear (the old key still opens the sealed files), then seal with the new key.
    const clear = new FileMemoryStore(file, { ...NO_LEGS, encryption: false });
    await clear.put({ ...base, content: "Bo's note during the key change" });
    expect(isSealedMemoryFile(await readFile(sidecarOf(file), "utf8"))).toBe(false);
    await unlink(`${file}.key`);
    const newKey = randomBytes(32);
    const rotated = new FileMemoryStore(file, { ...NO_LEGS, encryption: { key: newKey }, migratePlaintext: true });
    expect((await rotated.listTombstones()).map((entry) => entry.id)).toEqual([record.id]);
    const raw = await readFile(sidecarOf(file), "utf8");
    expect(isSealedMemoryFile(raw)).toBe(true);
    expect(raw).not.toContain(ERASURE_CANARY);
    expect(JSON.parse(raw).keyId).toBe(keyIdOf(newKey));
    expect(JSON.parse(raw).keyId).not.toBe(keyIdOf(oldKey));
    await expect(new FileMemoryStore(file, { ...NO_LEGS, encryption: { key: oldKey } }).listTombstones()).rejects.toBeInstanceOf(MemoryFileKeyError);
    expect((await rotated.restore(record.id))?.content).toBe(`${ERASURE_CANARY} (parked)`);
  });
});

describe("review follow-ups: the sealed sidecar in ordinary store moves and migrations", () => {
  it("a store reached through a symlinked directory or moved to another directory opens and writes its sealed sidecar", async () => {
    const file = await filePath();
    const { record } = await parkedStore(file);
    const dir = path.dirname(file);
    const link = `${dir}-link`;
    await symlink(dir, link);
    dirs.push(link);
    const aliased = new FileMemoryStore(path.join(link, "memory.json"), NO_LEGS);
    await aliased.put({ ...base, content: "Bo writes through the symlinked directory" });
    expect((await aliased.listTombstones()).map((entry) => entry.id)).toEqual([record.id]);
    const moved = `${dir}-moved`;
    await rename(dir, moved);
    dirs.push(moved);
    const relocated = new FileMemoryStore(path.join(moved, "memory.json"), NO_LEGS);
    await relocated.put({ ...base, content: "Cy writes after the move" });
    expect((await relocated.restore(record.id))?.content).toBe(`${ERASURE_CANARY} (parked)`);
  });

  it("a clear-text store with a clear-text sidecar migrates with migratePlaintext and no keyfile yet", async () => {
    const file = await filePath();
    const { record } = await parkedStore(file, { encryption: false });
    const migrating = new FileMemoryStore(file, { ...NO_LEGS, migratePlaintext: true });
    expect((await migrating.listTombstones()).map((entry) => entry.id)).toEqual([record.id]);
    expect(isSealedMemoryFile(await readFile(sidecarOf(file), "utf8"))).toBe(true);
    expect(await migrating.delete("mem_never_held")).toBe(false);
    expect((await migrating.restore(record.id))?.content).toBe(`${ERASURE_CANARY} (parked)`);
  });

  it("a delete of an absent id on a new store creates no keyfile", async () => {
    const file = await filePath();
    expect(await new FileMemoryStore(file, NO_LEGS).delete("mem_never_held")).toBe(false);
    await expect(access(`${file}.key`)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
