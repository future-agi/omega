/**
 * A store resolves its root (the directory that holds its document) once in the constructor, so a symlinked root or a symlinked parent works and the
 * link stays a link: the store and its keyfile live in the real directory. A symlink at the document name is refused: a write rejects with
 * StoreFileRefusedError (MEM_STORE_FILE_REFUSED), a read of the document through it rejects too, and no key, document or log is written beside the link
 * or through it, and a keyfile an earlier release left under the name of the symlink is not read.
 */
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StoreFileRefusedError } from "./store-file-write.js";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function layout(): Promise<{ alias: string; real: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-file-key-link-"));
  dirs.push(root);
  await mkdir(path.join(root, "data"));
  await mkdir(path.join(root, "app"));
  const real = path.join(await import("node:fs/promises").then((fs) => fs.realpath(root)), "data", "mem.json");
  const alias = path.join(root, "app", "memory.json");
  await symlink(real, alias);
  return { alias, real };
}
const base = { kind: "note" as const, scope: "workspace" as const, workspaceId: "ws", tags: [], importance: 0.5 };

describe("a symlink at the document name is refused, and a symlinked root shares one key", () => {
  it("refuses a write and a read through the symlink, and writes no key, document or log beside either name", async () => {
    const { alias, real } = await layout();
    const seed = await new FileMemoryStore(real).put({ ...base, content: "via real path" });
    const heldDocument = await readFile(real, "utf8");
    const heldKey = await readFile(`${real}.key`, "utf8");
    const before = (await readdir(path.dirname(real))).sort();
    await expect(new FileMemoryStore(alias).put({ ...base, content: "via link" })).rejects.toBeInstanceOf(StoreFileRefusedError);
    await expect(new FileMemoryStore(alias).get(seed.id)).rejects.toBeInstanceOf(StoreFileRefusedError);
    expect((await lstat(alias)).isSymbolicLink(), "the link is still a link").toBe(true);
    await expect(stat(`${alias}.key`)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(real, "utf8"), "the document is byte-identical").toBe(heldDocument);
    expect(await readFile(`${real}.key`, "utf8"), "the key is byte-identical").toBe(heldKey);
    expect((await readdir(path.dirname(real))).sort(), "nothing new exists beside the real document").toEqual(before);
    expect(await readdir(path.dirname(alias)), "nothing new exists beside the link").toEqual(["memory.json"]);
    expect((await new FileMemoryStore(real).get(seed.id))?.content).toBe("via real path");
  });

  it("writes through a symlinked root directory and reads through the real path, with the key beside the real file", async () => {
    const { real } = await layout();
    const root = path.dirname(path.dirname(real));
    const rootLink = path.join(root, "root-link");
    await symlink(path.dirname(real), rootLink);
    const saved = await new FileMemoryStore(path.join(rootLink, "mem.json")).put({ ...base, content: "via root link" });
    expect((await readFile(`${real}.key`, "utf8")).trim()).toHaveLength(44);
    await expect(stat(`${path.join(rootLink, "mem.json")}.key`)).resolves.toBeDefined(); // the same file, reached through the linked root
    expect((await lstat(rootLink)).isSymbolicLink(), "the root is still a link").toBe(true);
    expect((await new FileMemoryStore(real).get(saved.id))?.content).toBe("via root link");
    expect(Buffer.from(await new FileMemoryStore(real).exportEncryptionKey(), "base64")).toHaveLength(32);
  });

  it("refuses a store opened on a symlink even when an earlier release left the keyfile under the link's name, and reads no key from it", async () => {
    const { alias, real } = await layout();
    const saved = await new FileMemoryStore(real).put({ ...base, content: "old layout" });
    await rename(`${real}.key`, `${alias}.key`);
    const heldDocument = await readFile(real, "utf8");
    const heldKey = await readFile(`${alias}.key`, "utf8");
    await expect(new FileMemoryStore(alias).get(saved.id)).rejects.toBeInstanceOf(StoreFileRefusedError);
    await expect(new FileMemoryStore(alias).put({ ...base, content: "via link" })).rejects.toBeInstanceOf(StoreFileRefusedError);
    expect((await lstat(alias)).isSymbolicLink(), "the link is still a link").toBe(true);
    expect(await readFile(real, "utf8"), "the document is byte-identical").toBe(heldDocument);
    expect(await readFile(`${alias}.key`, "utf8"), "the keyfile is byte-identical").toBe(heldKey);
    await expect(stat(`${real}.key`), "no key was created beside the real document").rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(path.dirname(real)), "nothing new exists beside the real document").toEqual(["mem.json"]);
  });
});
