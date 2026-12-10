/** `exportEncryptionKey` (omega memory key export) prints only a key that opens the store's sealed envelope. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MEMORY_FILE_KEY_ENV } from "./stores/memory-file-encryption.js";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
const saved = process.env[MEMORY_FILE_KEY_ENV];
beforeEach(() => { delete process.env[MEMORY_FILE_KEY_ENV]; });
afterEach(async () => {
  if (saved === undefined) delete process.env[MEMORY_FILE_KEY_ENV]; else process.env[MEMORY_FILE_KEY_ENV] = saved;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-file-key-export-"));
  dirs.push(dir);
  return dir;
}
const base = { kind: "note" as const, scope: "workspace" as const, workspaceId: "ws", tags: [], importance: 0.5 };
const OTHER = Buffer.alloc(32, 5).toString("base64");

describe("key export checks the key against the store's envelope", () => {
  it("refuses an environment key that does not open a store sealed with its keyfile", async () => {
    const file = path.join(await tmp(), "memory.json");
    const store = new FileMemoryStore(file);
    await store.put({ ...base, content: "x" });
    const real = await store.exportEncryptionKey();
    process.env[MEMORY_FILE_KEY_ENV] = OTHER;
    await expect(new FileMemoryStore(file).exportEncryptionKey()).rejects.toMatchObject({ name: "MemoryFileKeyError", code: "key_mismatch" });
    delete process.env[MEMORY_FILE_KEY_ENV];
    expect(await new FileMemoryStore(file).exportEncryptionKey()).toBe(real);
  });

  it("exports an environment key that is the store's key", async () => {
    const file = path.join(await tmp(), "memory.json");
    process.env[MEMORY_FILE_KEY_ENV] = OTHER;
    await new FileMemoryStore(file).put({ ...base, content: "x" });
    expect(await new FileMemoryStore(file).exportEncryptionKey()).toBe(OTHER);
  });

  it("refuses a clear-text store, even when a key is configured", async () => {
    const file = path.join(await tmp(), "memory.json");
    await new FileMemoryStore(file, { encryption: false }).put({ ...base, content: "x" });
    process.env[MEMORY_FILE_KEY_ENV] = OTHER;
    await expect(new FileMemoryStore(file).exportEncryptionKey()).rejects.toMatchObject({ name: "MemoryFileKeyError", code: "key_missing" });
  });

  it("refuses a store that does not exist or is empty, even when a key is configured", async () => {
    const dir = await tmp();
    process.env[MEMORY_FILE_KEY_ENV] = OTHER;
    await expect(new FileMemoryStore(path.join(dir, "absent.json")).exportEncryptionKey()).rejects.toMatchObject({ code: "key_missing" });
    await writeFile(path.join(dir, "empty.json"), "");
    await expect(new FileMemoryStore(path.join(dir, "empty.json")).exportEncryptionKey()).rejects.toMatchObject({ code: "key_missing" });
  });
});
