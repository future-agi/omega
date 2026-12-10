/**
 * fi-security P2-a: a sealed (default) file store never falls back to plaintext. Any existing non-empty file
 * that is not a valid envelope is refused with `sealed_damaged`; clear text is read only through the explicit
 * one-time `migratePlaintext: true` option.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryFileKeyError } from "./stores/memory-file-encryption.js";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-file-sealed-only-"));
  dirs.push(dir);
  return dir;
}
const base = { kind: "note" as const, scope: "workspace" as const, workspaceId: "ws", tags: [], importance: 0.5 };
const PLANTED = "PLANTED-PLAINTEXT-5521";

async function plaintextFile(file: string, content: string): Promise<string> {
  const old = new FileMemoryStore(file, { encryption: false });
  return (await old.put({ ...base, content })).id;
}

describe("a sealed file store refuses anything that is not a valid envelope", () => {
  it("(a) refuses a file of plain JSON records with sealed_damaged and does not read it", async () => {
    const file = path.join(await tmp(), "memory.json");
    const id = await plaintextFile(file, PLANTED);
    const store = new FileMemoryStore(file);
    await expect(store.get(id)).rejects.toMatchObject({ name: "MemoryFileKeyError", code: "sealed_damaged" });
    await expect(store.list()).rejects.toMatchObject({ code: "sealed_damaged" });
    await expect(store.put({ ...base, content: "later" })).rejects.toMatchObject({ code: "sealed_damaged" });
    expect(await readFile(file, "utf8")).toContain(PLANTED); // refused, not rewritten
  });

  it("(b) refuses truncated or garbage bytes with sealed_damaged", async () => {
    const dir = await tmp();
    const file = path.join(dir, "memory.json");
    await new FileMemoryStore(file).put({ ...base, content: "x" });
    const sealed = await readFile(file, "utf8");
    await writeFile(file, sealed.slice(0, Math.floor(sealed.length / 2)));
    await expect(new FileMemoryStore(file).list()).rejects.toMatchObject({ code: "sealed_damaged" });
    await writeFile(file, "\u0000\u0001garbage that is not json");
    await expect(new FileMemoryStore(file).list()).rejects.toMatchObject({ code: "sealed_damaged" });
    await writeFile(file, "[1,2,3]\n");
    await expect(new FileMemoryStore(file).list()).rejects.toMatchObject({ code: "sealed_damaged" });
  });

  it("(c) the explicit migration accepts a plaintext file once and leaves it sealed", async () => {
    const file = path.join(await tmp(), "memory.json");
    const id = await plaintextFile(file, PLANTED);
    const migrating = new FileMemoryStore(file, { migratePlaintext: true });
    expect((await migrating.get(id))?.content).toBe(PLANTED);
    await migrating.put({ ...base, content: "next" });
    expect(await readFile(file, "utf8")).not.toContain(PLANTED);
    const plain = new FileMemoryStore(file); // no option: the file is sealed now, and reads
    expect((await plain.list()).map((r) => r.content).sort()).toEqual(["next", PLANTED].sort());
  });

  it("(c2) migratePlaintext is read as own data: an inherited or accessor value does not enable it", async () => {
    const file = path.join(await tmp(), "memory.json");
    const id = await plaintextFile(file, PLANTED);
    await expect(new FileMemoryStore(file, Object.create({ migratePlaintext: true })).get(id)).rejects.toMatchObject({ code: "sealed_damaged" });
    let read = 0;
    const options = Object.defineProperty({}, "migratePlaintext", { enumerable: true, get() { read += 1; return true; } });
    await expect(new FileMemoryStore(file, options).get(id)).rejects.toMatchObject({ code: "sealed_damaged" });
    expect(read).toBe(0);
  });

  it("(d) encryption: false still reads and writes plaintext", async () => {
    const file = path.join(await tmp(), "memory.json");
    const id = await plaintextFile(file, PLANTED);
    const store = new FileMemoryStore(file, { encryption: false });
    expect((await store.get(id))?.content).toBe(PLANTED);
    await store.put({ ...base, content: "more" });
    expect(await readFile(file, "utf8")).toContain(PLANTED);
  });

  it("(e) a missing or empty file is a new store", async () => {
    const dir = await tmp();
    const missing = new FileMemoryStore(path.join(dir, "absent.json"));
    expect(await missing.list()).toEqual([]);
    await missing.put({ ...base, content: "first" });
    const emptyFile = path.join(dir, "empty.json");
    await writeFile(emptyFile, "");
    const empty = new FileMemoryStore(emptyFile);
    expect(await empty.list()).toEqual([]);
    await empty.put({ ...base, content: "first" });
    expect((await new FileMemoryStore(emptyFile).list()).map((r) => r.content)).toEqual(["first"]);
  });

  it("(g) no key error message carries a file or keyfile path, and operators still get the paths on a non-enumerable property", async () => {
    const dir = await tmp();
    const file = path.join(dir, "memory.json");
    const messages: Error[] = [];
    const capture = async (run: () => Promise<unknown>): Promise<void> => {
      try { await run(); } catch (error) { messages.push(error as Error); }
    };
    // damaged (plaintext in a sealed store)
    const id = await plaintextFile(file, PLANTED);
    await capture(() => new FileMemoryStore(file).get(id));
    // missing keyfile, wrong key, tampered envelope, invalid key
    const sealedFile = path.join(dir, "sealed.json");
    const key = Buffer.alloc(32, 7).toString("base64");
    await new FileMemoryStore(sealedFile, { encryption: { key } }).put({ ...base, content: "x" });
    await capture(() => new FileMemoryStore(sealedFile).list());
    await capture(() => new FileMemoryStore(sealedFile, { encryption: { key: Buffer.alloc(32, 9).toString("base64") } }).list());
    await capture(() => new FileMemoryStore(sealedFile, { encryption: { key: "short" } }).list());
    await capture(() => new FileMemoryStore(sealedFile, { encryption: { keyFile: path.join(dir, "no-such.key") } }).list());
    const envelope = JSON.parse(await readFile(sealedFile, "utf8")) as { data: string };
    envelope.data = Buffer.from("tampered").toString("base64");
    await writeFile(sealedFile, `${JSON.stringify(envelope)}\n`);
    await capture(() => new FileMemoryStore(sealedFile, { encryption: { key } }).list());
    expect(messages.length).toBe(6);
    for (const error of messages) {
      expect(error).toBeInstanceOf(MemoryFileKeyError);
      expect(error.message).not.toContain(dir);
      expect(error.message).not.toContain("memory.json");
      expect(error.message).not.toContain("sealed.json");
      expect(error.message).not.toContain(".key");
      expect(JSON.stringify(error)).not.toContain(dir);
      expect(Object.keys(error)).not.toContain("path");
    }
    expect((messages[0] as MemoryFileKeyError & { path?: string }).path).toBe(file);
  });
});
