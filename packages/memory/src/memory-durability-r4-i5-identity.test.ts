/**
 * R4 durability line, I5 and I6 (fi-security ruling): the erase pins the identity (dev/ino) of the document at its start and rechecks it in every
 * locked step and before the receipt; a hardlinked document or sidecar, a retargeted or replaced document, and a read log that lives outside the
 * store dir (another directory, or a link) each leave the receipt unverified with a machine reason and no path. The erase still removes every live
 * record it can reach, and the store does not write through a link. A store resolves its root (the directory that holds its document) once in the
 * constructor, so a symlinked root or a symlinked parent works and the link stays a link. A symlink at the document name is refused: a write rejects
 * with StoreFileRefusedError (MEM_STORE_FILE_REFUSED), a read of the document through it rejects too, and nothing is written to the link target.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { copyFileSync, existsSync, linkSync, lstatSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import { StoreFileRefusedError } from "./store-file-write.js";
import { MemoryReadLogSidecar } from "./stores/memory-read-log.js";
import { memoryDeletionReceiptToJson, verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_71";
const BO = "Bo keeps the spare key ERASURE_CANARY_72";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const tenant = { orgId: "org-a", workspaceId: "w" };

async function fresh(options: object = { encryption: false }) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-r4-i5-"));
  dirs.push(root);
  const dir = path.join(root, "store");
  const outside = path.join(root, "outside");
  await mkdir(dir);
  await mkdir(outside);
  const file = path.join(dir, "memory.json");
  return { root, dir, outside, file, sidecar: `${file}.tombstones.json`, readLogFile: `${file}.reads.jsonl`, open: (extra: object = {}) => new FileMemoryStore(file, { embedder: null, ...options, ...extra } as never) };
}

/** A document reached through a link: the real document sits in `real/`, the store is opened on the link in `linked/`. */
async function linked(extra: object = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-r4-i5-link-"));
  dirs.push(root);
  const real = path.join(root, "A");
  const other = path.join(root, "B");
  const through = path.join(root, "L");
  for (const dir of [real, other, through]) await mkdir(dir);
  const document = path.join(real, "memory.json");
  const link = path.join(through, "memory.json");
  const make = (target: string) => new FileMemoryStore(target, { embedder: null, encryption: false, ...extra } as never);
  return { root, real, other, through, document, link, make, openLink: () => make(link) };
}

const reasonOf = (receipt: object): unknown => (receipt as { physicalResidualReason?: unknown }).physicalResidualReason;
type Receipt = Awaited<ReturnType<typeof verifiablyDeleteMemory>>;

/** A receipt that is unverified over a residual, with the given machine reason, and nothing in its JSON that names a path, a file or a text. */
function expectResidual(receipt: Receipt, reason: string, hidden: string[]): void {
  expect(receipt.verified, `the receipt must not say verified (reason ${reason})`).toBe(false);
  expect(receipt.physicalResidual, `physicalResidual must be true (reason ${reason})`).toBe(true);
  expect(reasonOf(receipt), "physicalResidualReason is a machine string").toBe(reason);
  const json = JSON.stringify(memoryDeletionReceiptToJson(receipt)) + JSON.stringify(receipt);
  for (const secret of [...hidden, "ERASURE_CANARY", "damaged-", "/tmp", tmpdir()]) expect(json, `the receipt JSON must not hold ${secret}`).not.toContain(secret);
}

/** Runs `step` once, on the first call of `target[method]`, before (or after) that call delegates to the original. */
function hookOnce(target: object, method: string, step: () => void | Promise<void>, when: "before" | "after" = "before"): void {
  const holder = target as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const original = holder[method]!;
  let fired = false;
  holder[method] = async function (...args: unknown[]): Promise<unknown> {
    const first = !fired;
    fired = true;
    if (first && when === "before") await step();
    const result = await original.apply(target, args);
    if (first && when === "after") await step();
    return result;
  };
}

const inodeOf = (file: string): number => statSync(file).ino;
const hasLive = async (store: FileMemoryStore, id: string): Promise<boolean> => (await store.list()).some((record) => record.id === id);
const viewOf = (store: FileMemoryStore) => createTenantScopedMemoryStore(store as never, tenant, { tenancy: "multi-tenant" });
const swapInOtherInode = (file: string): void => { copyFileSync(file, `${file}.swap`); renameSync(`${file}.swap`, file); };

describe("R4-I5: a retargeted or replaced document leaves the receipt unverified", () => {
  it("a store opened on a symlink at the document name is refused, and a retarget of the link writes nothing outside the store", async () => {
    const at = await linked({ readLog: false });
    const first = at.make(at.document);
    const ana = await first.put({ ...base, content: ANA, tags: ["Ana"] });
    symlinkSync(at.document, at.link);
    const held = readFileSync(at.document, "utf8");
    const store = at.openLink();
    await expect(store.load(), "a read of the document through the link is refused").rejects.toThrow(StoreFileRefusedError);
    await expect(verifiablyDeleteMemory(store, ana.id, FAST), "an erase through the link is refused").rejects.toThrow(StoreFileRefusedError);
    copyFileSync(at.document, path.join(at.other, "memory.json"));
    symlinkSync(path.join(at.other, "memory.json"), `${at.link}.next`);
    renameSync(`${at.link}.next`, at.link); // the link names the copy in B
    await expect(at.openLink().put({ ...base, content: BO, tags: ["Bo"] }), "a write through the retargeted link is refused").rejects.toThrow(StoreFileRefusedError);
    expect(lstatSync(at.link).isSymbolicLink(), "the link is still a link").toBe(true);
    expect(readFileSync(at.document, "utf8"), "the real document is byte-identical").toBe(held);
    expect(readFileSync(path.join(at.other, "memory.json"), "utf8"), "the retarget copy is byte-identical").toBe(held);
    expect(readdirSync(at.other), "nothing new exists in the other directory").toEqual(["memory.json"]);
  });

  it("a document replaced by another inode between the locked steps gives document_identity_changed", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const bo = await store.put({ ...base, content: BO, tags: ["Bo"] });
    await store.load();
    let before = 0, after = 0;
    hookOnce(store, "redactMemoryOperations", () => { before = inodeOf(at.file); swapInOtherInode(at.file); after = inodeOf(at.file); });
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expect(after, "the swap gave the document another inode").not.toBe(before);
    expectResidual(receipt, "document_identity_changed", [at.dir]);
    expect(receipt.deleted, "the erase still removed Ana").toBe(true);
    expect(await hasLive(at.open(), ana.id), "Ana has no live record after the erase").toBe(false);
    expect(await hasLive(at.open(), bo.id), "Bo's record is untouched").toBe(true);
  });

  it("a document replaced after the last locked step, before the receipt, gives document_identity_changed", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await store.load();
    hookOnce(store, "redactMemoryOperations", () => swapInOtherInode(at.file), "after");
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expectResidual(receipt, "document_identity_changed", [at.dir]);
  });

  it("a tenant view's receipt carries the same reason and no path when the document is replaced between steps", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, orgId: "org-a", content: ANA, tags: ["Ana"] } as never);
    const view = viewOf(store);
    hookOnce(view, "redactMemoryOperations", () => swapInOtherInode(at.file));
    const receipt = await verifiablyDeleteMemory(view, ana.id, FAST);
    expectResidual(receipt, "document_identity_changed", [at.dir, "org-a"]);
  });
});

describe("R4-I5: a document or sidecar with another hardlink leaves the receipt unverified", () => {
  it("a hardlinked document gives hardlinked_store_file, and the erase still removes the live record from the path it was called on", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const bo = await store.put({ ...base, content: BO, tags: ["Bo"] });
    linkSync(at.file, path.join(at.outside, "backup.json"));
    expect(statSync(at.file).nlink, "the document has a second name").toBe(2);
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expectResidual(receipt, "hardlinked_store_file", [at.dir, at.outside]);
    expect(await hasLive(at.open(), ana.id), "the erase removed Ana from the document it was called on").toBe(false);
    expect(await hasLive(at.open(), bo.id), "Bo's record is untouched").toBe(true);
    expect(await readFile(at.file, "utf8"), "the document at the called path no longer holds the canary").not.toContain("ERASURE_CANARY_71");
  });

  it("a hardlinked document of a sealed store gives hardlinked_store_file", async () => {
    const at = await fresh({});
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    linkSync(at.file, path.join(at.outside, "backup.json"));
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expectResidual(receipt, "hardlinked_store_file", [at.dir, at.outside]);
    expect(await hasLive(at.open(), ana.id), "the erase removed Ana").toBe(false);
  });

  it("a hardlinked sidecar holding Ana's parked copy gives hardlinked_store_file", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    expect(await readFile(at.sidecar, "utf8"), "the sidecar holds the parked copy").toContain("ERASURE_CANARY_71");
    linkSync(at.sidecar, path.join(at.outside, "sidecar-copy.json"));
    const receipt = await verifiablyDeleteMemory(at.open(), ana.id, FAST);
    expectResidual(receipt, "hardlinked_store_file", [at.dir, at.outside]);
    expect(await readFile(at.sidecar, "utf8").catch(() => ""), "the sidecar at the called path no longer holds the canary").not.toContain("ERASURE_CANARY_71");
  });

  it("a hardlinked sidecar of an unrelated tombstone still gives hardlinked_store_file for Ana's live erase", async () => {
    const at = await fresh();
    const store = at.open();
    const bo = await store.put({ ...base, content: BO, tags: ["Bo"] });
    await store.tombstone(bo.id, { reason: "decay-eviction" });
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    linkSync(at.sidecar, path.join(at.outside, "sidecar-copy.json"));
    const receipt = await verifiablyDeleteMemory(at.open(), ana.id, FAST);
    expectResidual(receipt, "hardlinked_store_file", [at.dir, at.outside]);
    expect(await hasLive(at.open(), ana.id), "the erase removed Ana").toBe(false);
  });

  it("a tenant view's receipt carries hardlinked_store_file and no path for a hardlinked document", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, orgId: "org-a", content: ANA, tags: ["Ana"] } as never);
    linkSync(at.file, path.join(at.outside, "backup.json"));
    const receipt = await verifiablyDeleteMemory(viewOf(store), ana.id, FAST);
    expectResidual(receipt, "hardlinked_store_file", [at.dir, at.outside, "org-a"]);
  });
});

describe("R4-I5: guards, a store that holds its document and sidecars alone verifies", () => {
  it("with no hardlink and no identity change the receipt verifies, with no reason, across the store's own rewrites of the document", async () => {
    const at = await fresh();
    const store = at.open();
    const bo = await store.put({ ...base, content: BO, tags: ["Bo"] });
    await store.tombstone(bo.id, { reason: "decay-eviction" });
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await store.update(ana.id, { importance: 0.9 } as never);
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expect(receipt.verified, "a store with one name per file verifies").toBe(true);
    expect(receipt.physicalResidual).toBe(false);
    expect(reasonOf(receipt), "no reason when nothing is residual").toBeUndefined();
  });

  it("a store reached through a symlinked root directory verifies, with no reason, and the root stays a link", async () => {
    const at = await linked({ readLog: false });
    const rootLink = path.join(at.root, "R");
    symlinkSync(at.real, rootLink);
    const store = at.make(path.join(rootLink, "memory.json"));
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expect(receipt.verified, "a symlinked root held steady verifies").toBe(true);
    expect(reasonOf(receipt)).toBeUndefined();
    expect(lstatSync(rootLink).isSymbolicLink(), "the root is still a link").toBe(true);
    expect(existsSync(at.document), "the document sits in the real directory").toBe(true);
  });

  it("a tenant view over an undisturbed store verifies, with no reason", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, orgId: "org-a", content: ANA, tags: ["Ana"] } as never);
    const receipt = await verifiablyDeleteMemory(viewOf(store), ana.id, FAST);
    expect(receipt.verified, "an undisturbed view receipt verifies").toBe(true);
    expect(reasonOf(receipt)).toBeUndefined();
  });
});

describe("R4-I6: a read log outside the store dir leaves the receipt unverified and is not written through", () => {
  const entryFor = (id: string): string => `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", op: "get", ids: [id], scopes: [] })}\n`;

  it("a symlinked reads log name in the store dir, pointing at an outside file that holds the erased id, gives read_log_outside_store", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await store.get(ana.id); // writes the real reads log
    const victim = path.join(at.outside, "victim.txt");
    const held = await readFile(at.readLogFile, "utf8");
    expect(held, "the read log names Ana's id").toContain(ana.id);
    await writeFile(victim, held, { mode: 0o600 });
    await rm(at.readLogFile);
    await symlink(victim, at.readLogFile);
    const receipt = await verifiablyDeleteMemory(at.open(), ana.id, FAST);
    expectResidual(receipt, "read_log_outside_store", [at.dir, at.outside]);
    expect(await readFile(victim, "utf8"), "the file the link points at stays byte-identical").toBe(held);
  });

  it("a read through a store whose reads log name is a symlink does not write through the link", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const victim = path.join(at.outside, "victim.txt");
    const original = entryFor("mem_other");
    await writeFile(victim, original, { mode: 0o600 });
    await symlink(victim, at.readLogFile);
    await store.get(ana.id);
    await store.list();
    expect(await readFile(victim, "utf8"), "the outside file is byte-identical after reads").toBe(original);
  });

  it("an erase does not write through the symlinked reads log name either", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const victim = path.join(at.outside, "victim.txt");
    const original = entryFor(ana.id) + entryFor("mem_other");
    await writeFile(victim, original, { mode: 0o600 });
    await symlink(victim, at.readLogFile);
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expect(receipt.verified, "a read log outside the store dir keeps the receipt unverified").toBe(false);
    expect(await readFile(victim, "utf8"), "the file the link points at is byte-identical after the erase").toBe(original);
    expect(await readdir(at.outside), "nothing else is written outside the store dir").toEqual(["victim.txt"]);
  });

  it("a read log whose name lives in another directory than the store dir gives read_log_outside_store", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const outsideLog = path.join(at.outside, "memory.json.reads.jsonl");
    (store as unknown as { readLog: unknown }).readLog = new MemoryReadLogSidecar(outsideLog, 1000, at.file);
    await store.get(ana.id);
    expect(await readFile(outsideLog, "utf8"), "the log in the other directory names Ana's id").toContain(ana.id);
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expectResidual(receipt, "read_log_outside_store", [at.dir, at.outside]);
  });

  it("a read through a symlink at the document name is refused and writes no read log beside the link", async () => {
    const at = await linked();
    const first = at.make(at.document);
    const ana = await first.put({ ...base, content: ANA, tags: ["Ana"] });
    symlinkSync(at.document, at.link);
    const held = readFileSync(at.document, "utf8");
    const store = at.openLink();
    await expect(store.get(ana.id), "a read through the link is refused").rejects.toThrow(StoreFileRefusedError);
    expect(existsSync(`${at.link}.reads.jsonl`), "no read log was written beside the link").toBe(false);
    expect(existsSync(`${at.document}.reads.jsonl`), "no read log was written beside the real document").toBe(false);
    expect(lstatSync(at.link).isSymbolicLink(), "the link is still a link").toBe(true);
    expect(readFileSync(at.document, "utf8"), "the real document is byte-identical").toBe(held);
    expect(readdirSync(at.through), "nothing new exists beside the link").toEqual(["memory.json"]);
  });

  it("a tenant view's receipt carries read_log_outside_store and no path for a symlinked reads log name", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, orgId: "org-a", content: ANA, tags: ["Ana"] } as never);
    await store.get(ana.id);
    const victim = path.join(at.outside, "victim.txt");
    await writeFile(victim, await readFile(at.readLogFile, "utf8"), { mode: 0o600 });
    await rm(at.readLogFile);
    await symlink(victim, at.readLogFile);
    const receipt = await verifiablyDeleteMemory(viewOf(at.open()), ana.id, FAST);
    expectResidual(receipt, "read_log_outside_store", [at.dir, at.outside, "org-a"]);
  });

  it("a regular read log inside the store dir is scrubbed and the receipt verifies, with no reason", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await store.get(ana.id);
    expect(await readFile(at.readLogFile, "utf8"), "the log names Ana's id before the erase").toContain(ana.id);
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expect(receipt.verified, "a regular read log inside the store dir does not block the receipt").toBe(true);
    expect(reasonOf(receipt)).toBeUndefined();
    expect(await readFile(at.readLogFile, "utf8"), "the id left the read log").not.toContain(ana.id);
  });
});
