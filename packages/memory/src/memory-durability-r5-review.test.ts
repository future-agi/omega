/**
 * R5 durability line, review round: (1) a symlink at the key file name is refused, also when it points at a valid key (the content of the
 * target does not decide); (2) a dangling symlink at the lock name is refused at once, not after the lock timeout; (3) a store root that is a
 * dangling symlink when the store opens and whose target is created later works and writes inside the target.
 * Synthetic fixtures (Ana); canaries ERASURE_CANARY_<n>; no network.
 */
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_61";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const SEALED = { embedder: null, selector: null } as const;
const CLEAR = { embedder: null, selector: null, encryption: false } as const;

async function world() {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r5-review-")));
  dirs.push(top);
  const store = path.join(top, "store");
  const outside = path.join(top, "outside");
  await mkdir(store);
  await mkdir(outside);
  return { top, store, outside, file: path.join(store, "memory.json") };
}
const refusal = async (run: () => Promise<unknown>): Promise<unknown> => { try { await run(); } catch (error) { return error; } return undefined; };

describe("R5 review: a symlink at the key file name is refused", () => {
  it("a link to a valid key file is refused with MEM_STORE_FILE_REFUSED, nothing is sealed, and the link and its target are untouched", async () => {
    const at = await world();
    const foreign = path.join(at.outside, "other.key");
    const keyText = randomBytes(32).toString("base64");
    await writeFile(foreign, keyText, { mode: 0o600 });
    await symlink(foreign, `${at.file}.key`);
    const error = await refusal(() => new FileMemoryStore(at.file, SEALED as never).put({ ...base, content: ANA }));
    expect((error as { code?: string } | undefined)?.code, "the put is refused with the store-file code").toBe("MEM_STORE_FILE_REFUSED");
    expect(existsSync(at.file), "no sealed document was written with the linked key").toBe(false);
    expect(lstatSync(`${at.file}.key`).isSymbolicLink(), "the link stays a link").toBe(true);
    expect(readFileSync(foreign, "utf8"), "the target is byte-identical").toBe(keyText);
  });

  it("a dangling link at the key file name is refused with MEM_STORE_FILE_REFUSED, not a raw ENOENT, and the target is not created", async () => {
    const at = await world();
    const target = path.join(at.outside, "created-by-key-link.key");
    await symlink(target, `${at.file}.key`);
    const error = await refusal(() => new FileMemoryStore(at.file, SEALED as never).put({ ...base, content: ANA }));
    expect((error as { code?: string } | undefined)?.code).toBe("MEM_STORE_FILE_REFUSED");
    expect(existsSync(target), "the dangling target is not created").toBe(false);
    expect(readdirSync(at.outside)).toEqual([]);
  });
});

describe("R5 review: a symlink at the lock name is refused at once", () => {
  it("a dangling link at the lock name rejects with MEM_STORE_FILE_REFUSED well inside the 30 s lock timeout", async () => {
    const at = await world();
    const target = path.join(at.outside, "created-by-lock-link");
    await symlink(target, `${at.file}.lock`);
    const started = performance.now();
    const error = await refusal(() => new FileMemoryStore(at.file, CLEAR as never).put({ ...base, content: ANA }));
    expect(performance.now() - started, "refused without waiting for the lock timeout").toBeLessThan(5000);
    expect((error as { code?: string } | undefined)?.code).toBe("MEM_STORE_FILE_REFUSED");
    expect(existsSync(target), "the dangling target is not created").toBe(false);
  }, 20000);
});

describe("R5 review: a root link that dangles when the store opens", () => {
  it("resolves to its target once the target exists, and the writes stay inside the target", async () => {
    const at = await world();
    const target = path.join(at.top, "mount");
    const link = path.join(at.top, "root-link");
    await symlink(target, link); // dangling: the mount point does not exist yet
    const store = new FileMemoryStore(path.join(link, "memory.json"), CLEAR as never);
    await mkdir(target);
    const record = await store.put({ ...base, content: ANA });
    expect(record.id).toBeTypeOf("string");
    expect(readdirSync(target), "the document is written inside the target").toContain("memory.json");
    expect(lstatSync(link).isSymbolicLink(), "the link stays a link").toBe(true);
  });
});
