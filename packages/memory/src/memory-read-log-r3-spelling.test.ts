/**
 * R3 durability line, S2-2: a file store's read log is `<path>.reads.jsonl`, named from the path the store was opened with. An earlier release could
 * leave a second read log under the name of a file symlink that pointed at the document, and an erase through one left the id in the other while the
 * receipt said verified. A store resolves its root (the directory that holds its document) once in the constructor, so a symlinked root or a symlinked
 * parent works and the link stays a link. A symlink at the document name is refused: a write rejects with StoreFileRefusedError (MEM_STORE_FILE_REFUSED),
 * a read of the document through it rejects too, and nothing is written to the link target or beside the link. A read log left under the symlink's
 * name beside the document is still scrubbed by an erase through the real path.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { lstatSync } from "node:fs";
import { copyFile, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { StoreFileRefusedError } from "./store-file-write.js";
import { FileMemoryStore } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_94";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, tags: [] as string[], metadata: {} };

async function twoSpellings() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r3-readlog-"));
  dirs.push(dir);
  const real = path.join(dir, "memory.json"), alias = path.join(dir, "link.json");
  const open = (file: string) => new FileMemoryStore(file, { embedder: null, selector: null, encryption: false } as never);
  const direct = open(real);
  const ana = await direct.put({ ...base, content: ANA });
  await symlink("memory.json", alias);
  return { direct, viaAlias: open(alias), ana, readsOfReal: `${real}.reads.jsonl`, readsOfAlias: `${alias}.reads.jsonl` };
}
const textOf = (file: string) => readFile(file, "utf8").catch(() => "(absent)");

describe("R3-S2-2: an erase scrubs the read log of every spelling of the document", () => {
  it("an erase through a symlink at the document name is refused, and no read log is written beside the link", async () => {
    const { direct, viaAlias, ana, readsOfReal, readsOfAlias } = await twoSpellings();
    const dir = path.dirname(readsOfReal);
    await direct.get(ana.id); // the real-path spelling's log names her
    const heldDocument = await readFile(path.join(dir, "memory.json"), "utf8");
    const heldLog = await textOf(readsOfReal);
    expect(heldLog).toContain(ana.id);
    await expect(viaAlias.get(ana.id)).rejects.toThrow(StoreFileRefusedError);
    await expect(verifiablyDeleteMemory(viaAlias, ana.id, FAST)).rejects.toThrow(StoreFileRefusedError);
    expect(lstatSync(path.join(dir, "link.json")).isSymbolicLink(), "the link is still a link").toBe(true);
    expect(await readFile(path.join(dir, "memory.json"), "utf8"), "the document is byte-identical").toBe(heldDocument);
    expect(await textOf(readsOfReal), "the real path's log is byte-identical").toBe(heldLog);
    expect(await textOf(readsOfAlias), "no log was written under the link's name").toBe("(absent)");
    expect((await readdir(dir)).sort(), "nothing new exists in the store dir").toEqual(["link.json", "memory.json", "memory.json.reads.jsonl"]);
  });

  it("an erase through the real path removes Ana's id from a read log an earlier release left under the symlink's name", async () => {
    const { direct, ana, readsOfReal, readsOfAlias } = await twoSpellings();
    await direct.get(ana.id);
    await copyFile(readsOfReal, readsOfAlias); // the leftover log names her too
    expect(await textOf(readsOfAlias)).toContain(ana.id);
    const receipt = await verifiablyDeleteMemory(direct, ana.id, FAST);
    expect(receipt.deleted).toBe(true);
    expect(receipt.verified).toBe(true);
    expect(await textOf(readsOfReal)).not.toContain(ana.id);
    expect(await textOf(readsOfAlias)).not.toContain(ana.id);
  });

  it("an erase through the real path removes it from the leftover log under the symlink's name on a plain delete too", async () => {
    const { direct, ana, readsOfReal, readsOfAlias } = await twoSpellings();
    await direct.get(ana.id);
    await copyFile(readsOfReal, readsOfAlias);
    expect(await direct.delete(ana.id, { redactContent: true })).toBe(true);
    expect(await textOf(readsOfReal)).not.toContain(ana.id);
    expect(await textOf(readsOfAlias)).not.toContain(ana.id);
  });
});
