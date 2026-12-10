/**
 * Known issue "The file store keeps clear text, and redaction is not erasure": `FileMemoryStore` seals its
 * document at rest by default, migrates a clear-text file on the next save, and erases clear text on
 * `redactContent`.
 */
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-file-enc-"));
  dirs.push(dir);
  return dir;
}
const base = { kind: "note" as const, scope: "workspace" as const, workspaceId: "ws", tags: [], importance: 0.5 };
const SECRET = "SECRET-CLEAR-TEXT-7731";

describe("FileMemoryStore encrypts at rest by default", () => {
  it("keeps the record text out of the file's bytes, and a new instance reads it back", async () => {
    const file = path.join(await tmp(), "memory.json");
    const store = new FileMemoryStore(file);
    const saved = await store.put({ ...base, content: `the launch code is ${SECRET}` });
    expect(await readFile(file, "utf8")).not.toContain(SECRET);
    expect(await readFile(file, "utf8")).not.toContain("launch code");
    const again = new FileMemoryStore(file);
    expect((await again.get(saved.id))?.content).toBe(`the launch code is ${SECRET}`);
  });

  it("creates a mode 0600 keyfile beside the store on the first write", async () => {
    const file = path.join(await tmp(), "memory.json");
    await new FileMemoryStore(file).put({ ...base, content: "x" });
    const mode = (await stat(`${file}.key`)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("migrates a clear-text file only when asked (migratePlaintext): it is read, and the next save writes it sealed", async () => {
    const file = path.join(await tmp(), "memory.json");
    const old = new FileMemoryStore(file, { encryption: false });
    const first = await old.put({ ...base, content: `old ${SECRET}` });
    expect(await readFile(file, "utf8")).toContain(SECRET);
    const store = new FileMemoryStore(file, { migratePlaintext: true });
    expect((await store.get(first.id))?.content).toBe(`old ${SECRET}`);
    await store.put({ ...base, content: "newer" });
    expect(await readFile(file, "utf8")).not.toContain(SECRET);
    expect((await new FileMemoryStore(file).list()).map((r) => r.content).sort()).toEqual(["newer", `old ${SECRET}`]);
  });

  it("encryption: false keeps writing clear text", async () => {
    const file = path.join(await tmp(), "memory.json");
    await new FileMemoryStore(file, { encryption: false }).put({ ...base, content: SECRET });
    expect(await readFile(file, "utf8")).toContain(SECRET);
  });

  it("takes a configured key, and refuses the wrong one or a lost keyfile with a named error", async () => {
    const dir = await tmp();
    const file = path.join(dir, "memory.json");
    const key = Buffer.alloc(32, 7).toString("base64");
    const store = new FileMemoryStore(file, { encryption: { key } });
    const saved = await store.put({ ...base, content: SECRET });
    await expect(stat(`${file}.key`)).rejects.toThrow();
    expect((await new FileMemoryStore(file, { encryption: { key } }).get(saved.id))?.content).toBe(SECRET);
    const wrong = new FileMemoryStore(file, { encryption: { key: Buffer.alloc(32, 9).toString("base64") } });
    await expect(wrong.list()).rejects.toMatchObject({ name: "MemoryFileKeyError" });
    await expect(new FileMemoryStore(file).list()).rejects.toMatchObject({ code: "key_missing" });
  });

  it("exports the key for backup", async () => {
    const file = path.join(await tmp(), "memory.json");
    const store = new FileMemoryStore(file);
    await store.put({ ...base, content: "x" });
    const exported = await store.exportEncryptionKey();
    expect(Buffer.from(exported, "base64")).toHaveLength(32);
    expect((await readFile(`${file}.key`, "utf8")).trim()).toBe(exported);
  });

  it("reads the encryption option as own data only: an accessor or inherited value is never invoked", async () => {
    const file = path.join(await tmp(), "memory.json");
    let read = 0;
    const options = Object.defineProperty({}, "encryption", { enumerable: true, get() { read += 1; return false; } });
    await new FileMemoryStore(file, options).put({ ...base, content: SECRET });
    expect(read).toBe(0);
    expect(await readFile(file, "utf8")).not.toContain(SECRET);
    const inherited = new FileMemoryStore(path.join(await tmp(), "m.json"), Object.create({ encryption: false }));
    await inherited.put({ ...base, content: SECRET });
    expect(await readFile((inherited as unknown as { filePath: string }).filePath, "utf8")).not.toContain(SECRET);
  });

  it("detects a changed sealed file instead of reading it", async () => {
    const file = path.join(await tmp(), "memory.json");
    await new FileMemoryStore(file).put({ ...base, content: "x" });
    const envelope = JSON.parse(await readFile(file, "utf8")) as { data: string };
    envelope.data = Buffer.from("tampered").toString("base64");
    await writeFile(file, `${JSON.stringify(envelope)}\n`);
    await chmod(file, 0o600);
    await expect(new FileMemoryStore(file).list()).rejects.toMatchObject({ name: "MemoryFileKeyError" });
  });

  it("redactContent on the file store leaves no copy of the clear text in the file", async () => {
    const file = path.join(await tmp(), "memory.json");
    const store = new FileMemoryStore(file);
    const saved = await store.put({ ...base, content: SECRET });
    await store.update(saved.id, { content: `${SECRET} edited` });
    expect(await store.delete(saved.id, { redactContent: true })).toBe(true);
    expect(await readFile(file, "utf8")).not.toContain(SECRET);
    expect(await readFile(file, "utf8")).not.toContain("edited");
  });
});
