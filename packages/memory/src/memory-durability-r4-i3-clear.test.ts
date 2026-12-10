/**
 * R4 durability line, I3 (A3): the operator's clear of damaged sidecars. `clearDamagedSidecars(store, { actorKind, dryRun? })` is the one path that removes a
 * damaged entry (`<sidecar>.damaged-<16 hex>`); `damagedSidecarsPresent(store)` is its read-only signal. The clear takes the raw file store, publishes ONE value-free
 * `record.delete` entry (`damaged_sidecar_cleared`, a count, the actor kind) in a locked document write before any unlink, unlinks with lstat/unlink only, and no
 * tenant view, proxy, in-memory store or plain object reaches it. Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import * as tombstones from "./stores/memory-tombstones.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) { // a directory the tests made read-only is made writable again so the removal succeeds
    try { for (const entry of readdirSync(dir, { recursive: true }) as string[]) { try { chmodSync(path.join(dir, entry), 0o700); } catch { /* gone */ } } } catch { /* gone */ }
  }
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const ANA = "Ana waters the ferns ERASURE_CANARY_31";
const BO = "Bo keeps the spare key ERASURE_CANARY_32";
const CY = "Cy files the quarterly notes ERASURE_CANARY_33";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, tags: [] as string[], metadata: { omegaRetentionClass: "operational" } };
const tenant = { orgId: "org-a", workspaceId: "w" };
const TAIL = ".tombstones.json.damaged-";

async function fresh(options: object = { encryption: false }) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r4-i3-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const outside = await mkdtemp(path.join(tmpdir(), "omega-r4-i3-out-"));
  dirs.push(outside);
  const damaged = (hex: string) => path.join(dir, `memory.json${TAIL}${hex}`);
  return { dir, file, outside, damaged, open: () => new FileMemoryStore(file, { embedder: null, ...options } as never) };
}

type ClearOptions = { actorKind: "operator" | "service"; dryRun?: boolean };
type ClearFn = (store: object, options: ClearOptions) => Promise<{ count: number; cleared: number }>;
type PresentFn = (store: object) => Promise<boolean>;
/** The new export, looked up at call time and asserted to exist, so a missing export fails on that assertion and not on an import error. */
function clearFn(): ClearFn {
  const fn = (tombstones as unknown as { clearDamagedSidecars?: unknown }).clearDamagedSidecars;
  expect(typeof fn, "clearDamagedSidecars is exported from stores/memory-tombstones.ts").toBe("function");
  return fn as ClearFn;
}
function presentFn(): PresentFn {
  const fn = (tombstones as unknown as { damagedSidecarsPresent?: unknown }).damagedSidecarsPresent;
  expect(typeof fn, "damagedSidecarsPresent is exported from stores/memory-tombstones.ts").toBe("function");
  return fn as PresentFn;
}

/** Every damaged-name entry in the store dir, by lstat (a link is never followed). */
const damagedNames = async (dir: string) => (await readdir(dir)).filter((name) => name.includes(TAIL)).sort();
/** The operation entries the document holds, read from the clear document file. */
const operationsOf = (file: string): { kind?: string; memoryId?: unknown; metadata?: Record<string, unknown> }[] => (JSON.parse(readFileSync(file, "utf8")) as { operations: never[] }).operations;
const clearedEntries = (file: string) => operationsOf(file).filter((operation) => operation.metadata?.op === "damaged_sidecar_cleared");
const removedEntries = (file: string) => operationsOf(file).filter((operation) => operation.metadata?.op === "damaged_sidecar_removed");
const typeOf = (file: string): string => { const s = lstatSync(file); return s.isSymbolicLink() ? "symlink" : s.isDirectory() ? "directory" : s.isFIFO() ? "fifo" : s.isSocket() ? "socket" : "file"; };

describe("R4-I3: damagedSidecarsPresent is a read-only, lstat-only signal", () => {
  it("both new names are exported from the tombstones module and from the package index", async () => {
    clearFn();
    presentFn();
    const index = (await import("./index.js")) as unknown as Record<string, unknown>;
    expect(typeof index.clearDamagedSidecars, "the package index re-exports clearDamagedSidecars").toBe("function");
    expect(typeof index.damagedSidecarsPresent, "the package index re-exports damagedSidecarsPresent").toBe("function");
  });

  it("reports false on a store dir that holds no damaged entry, and true on each type of entry, a dangling link and a directory included", async () => {
    const at = await fresh();
    const store = at.open();
    await store.put({ ...base, content: ANA });
    expect(await presentFn()(store), "a clean store dir holds no damaged entry").toBe(false);
    const types: [string, (file: string) => void][] = [
      ["a regular file", (file) => writeFileSync(file, `{"tombstones": [`, { mode: 0o600 })],
      ["a dangling symlink", (file) => symlinkSync(path.join(at.outside, "absent-target"), file)],
      ["a symlink to a live file", (file) => { writeFileSync(path.join(at.outside, "live.txt"), "x"); symlinkSync(path.join(at.outside, "live.txt"), file); }],
      ["a directory", (file) => mkdirSync(file)],
      ["a FIFO", (file) => { execFileSync("mkfifo", [file]); }]
    ];
    for (const [label, plant] of types) {
      for (const name of await damagedNames(at.dir)) await rm(path.join(at.dir, name), { recursive: true, force: true });
      expect(await presentFn()(store), "the entry was removed before the next type").toBe(false);
      plant(at.damaged("0123456789abcdef"));
      expect(await presentFn()(store), `${label} named <sidecar>.damaged-<16 hex> counts as a damaged entry`).toBe(true);
    }
  });

  it("does not follow a damaged symlink, does not write, and does not change the document", async () => {
    const at = await fresh();
    const store = at.open();
    await store.put({ ...base, content: ANA });
    const victim = path.join(at.outside, "victim.txt");
    writeFileSync(victim, "outside bytes");
    symlinkSync(victim, at.damaged("aaaaaaaaaaaaaaaa"));
    const before = readFileSync(at.file);
    expect(await presentFn()(store)).toBe(true);
    expect(readFileSync(at.file).equals(before), "a read-only signal leaves the document byte-identical").toBe(true);
    expect(readFileSync(victim, "utf8")).toBe("outside bytes");
    expect(await damagedNames(at.dir)).toEqual([`memory.json${TAIL}aaaaaaaaaaaaaaaa`]);
  });
});

describe("R4-I3: the dry run reports and changes nothing", () => {
  it("dryRun:true returns {count, cleared:0}, keeps every entry and publishes no operation entry", async () => {
    const at = await fresh();
    const store = at.open();
    await store.put({ ...base, content: ANA });
    writeFileSync(at.damaged("1111111111111111"), `{"tombstones": [{"record": {"content": "${BO}"`);
    symlinkSync(path.join(at.outside, "absent"), at.damaged("2222222222222222"));
    const before = readFileSync(at.file);
    const result = await clearFn()(store, { actorKind: "operator", dryRun: true });
    expect(result, "a dry run counts the entries and clears none").toEqual({ count: 2, cleared: 0 });
    expect(await damagedNames(at.dir)).toHaveLength(2);
    expect(readFileSync(at.file).equals(before), "a dry run writes no document").toBe(true);
    expect(clearedEntries(at.file)).toEqual([]);
  });
});

describe("R4-I3: the clear publishes ONE value-free entry, then removes every damaged entry with no-follow semantics", () => {
  it("removes a damaged file and a damaged symlink, leaves the symlink's target byte-identical, and returns {count, cleared}", async () => {
    const at = await fresh();
    const store = at.open();
    await store.put({ ...base, content: ANA });
    const victim = path.join(at.outside, "victim.txt");
    writeFileSync(victim, `{"keep": "ERASURE_CANARY_34"}`);
    writeFileSync(at.damaged("3333333333333333"), `{"tombstones": [{"record": {"content": "${BO}"`);
    symlinkSync(victim, at.damaged("4444444444444444"));
    const result = await clearFn()(store, { actorKind: "operator" });
    expect(result).toEqual({ count: 2, cleared: 2 });
    expect(await damagedNames(at.dir), "no damaged entry remains").toEqual([]);
    expect(readFileSync(victim, "utf8"), "the symlink's target is untouched").toBe(`{"keep": "ERASURE_CANARY_34"}`);
    expect(await damagedSidecarsPresentOf(store)).toBe(false);
  });

  it("publishes exactly one record.delete entry whose metadata is {op, count, actorKind} and holds no path, name, text or id", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA });
    for (const hex of ["5555555555555555", "6666666666666666", "7777777777777777"]) writeFileSync(at.damaged(hex), `{"tombstones": [{"record": {"id": "${ana.id}", "content": "${ANA}"`);
    await clearFn()(store, { actorKind: "operator" });
    const entries = clearedEntries(at.file);
    expect(entries, "ONE entry for the whole clear, not one per entry").toHaveLength(1);
    expect(entries[0]!.metadata, "the metadata is exactly op, count and actorKind").toEqual({ op: "damaged_sidecar_cleared", count: 3, actorKind: "operator" });
    expect(entries[0]!.kind).toBe("record.delete");
    const text = JSON.stringify(entries[0]);
    for (const secret of ["damaged-", at.dir, "ERASURE_CANARY", ana.id, "5555555555555555"]) expect(text, `the entry holds no ${secret.slice(0, 8)}`).not.toContain(secret);
  });

  it("records the actor kind the caller gave: service", async () => {
    const at = await fresh();
    const store = at.open();
    await store.put({ ...base, content: ANA });
    writeFileSync(at.damaged("8888888888888888"), `{"tombstones": [`);
    expect(await clearFn()(store, { actorKind: "service" })).toEqual({ count: 1, cleared: 1 });
    expect(clearedEntries(at.file).map((entry) => entry.metadata)).toEqual([{ op: "damaged_sidecar_cleared", count: 1, actorKind: "service" }]);
  });

  it("publishes the entry before the first unlink: an entry the process cannot unlink still has its audit entry, with the full count", async () => {
    if (process.getuid?.() === 0) return; // a root process unlinks through any mode
    const at = await fresh();
    const store = at.open();
    await store.put({ ...base, content: ANA });
    const locked = at.damaged("9999999999999999");
    mkdirSync(path.join(locked, "inner"), { recursive: true });
    writeFileSync(path.join(locked, "inner", "held.txt"), BO);
    chmodSync(path.join(locked, "inner"), 0o500); // the file inside cannot be unlinked
    writeFileSync(at.damaged("aaaaaaaaaaaaaaab"), `{"tombstones": [`);
    await clearFn()(store, { actorKind: "operator" }).catch(() => undefined); // a failed unlink may reject; the audit entry is the assertion
    const entries = clearedEntries(at.file);
    expect(entries, "the entry was published before the unlink that failed").toHaveLength(1);
    expect(entries[0]!.metadata).toEqual({ op: "damaged_sidecar_cleared", count: 2, actorKind: "operator" });
    chmodSync(path.join(locked, "inner"), 0o700);
  });

  it("removes a damaged directory recursively without following a link inside it, so a file in an outside directory survives", async () => {
    const at = await fresh();
    const store = at.open();
    await store.put({ ...base, content: ANA });
    mkdirSync(path.join(at.outside, "keep"));
    writeFileSync(path.join(at.outside, "keep", "survivor.txt"), "ERASURE_CANARY_35");
    const folder = at.damaged("bbbbbbbbbbbbbbbb");
    mkdirSync(path.join(folder, "nested"), { recursive: true });
    writeFileSync(path.join(folder, "nested", "inner.txt"), BO);
    symlinkSync(path.join(at.outside, "keep"), path.join(folder, "nested", "link-to-outside"));
    symlinkSync(path.join(at.outside, "keep", "survivor.txt"), path.join(folder, "link-to-file"));
    expect(await clearFn()(store, { actorKind: "operator" })).toEqual({ count: 1, cleared: 1 });
    expect(await damagedNames(at.dir), "the damaged directory is gone").toEqual([]);
    expect(readFileSync(path.join(at.outside, "keep", "survivor.txt"), "utf8"), "a link inside the directory was removed as a link").toBe("ERASURE_CANARY_35");
  });

  it("removes a FIFO, a socket and a dangling link", async () => {
    const at = await fresh();
    const store = at.open();
    await store.put({ ...base, content: ANA });
    execFileSync("mkfifo", [at.damaged("cccccccccccccccc")]);
    symlinkSync(path.join(at.outside, "absent-link-target"), at.damaged("dddddddddddddddd"));
    const socketPath = at.damaged("eeeeeeeeeeeeeeee");
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
    try {
      expect(typeOf(socketPath)).toBe("socket");
      expect(await clearFn()(store, { actorKind: "operator" })).toEqual({ count: 3, cleared: 3 });
      expect(await damagedNames(at.dir), "the FIFO, the socket and the dangling link are gone").toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("with no damaged entry returns {count:0, cleared:0} and publishes no entry and no document write", async () => {
    const at = await fresh();
    const store = at.open();
    await store.put({ ...base, content: ANA });
    const before = readFileSync(at.file);
    expect(await clearFn()(store, { actorKind: "operator" })).toEqual({ count: 0, cleared: 0 });
    expect(clearedEntries(at.file), "no damaged entry means no audit entry").toEqual([]);
    expect(readFileSync(at.file).equals(before), "no document write for an empty clear").toBe(true);
  });

  it("a second clear after the first finds nothing and publishes no second entry", async () => {
    const at = await fresh();
    const store = at.open();
    await store.put({ ...base, content: ANA });
    writeFileSync(at.damaged("0000000000000001"), `{"tombstones": [`);
    await clearFn()(store, { actorKind: "operator" });
    expect(await clearFn()(store, { actorKind: "operator" })).toEqual({ count: 0, cleared: 0 });
    expect(clearedEntries(at.file)).toHaveLength(1);
  });

  it("the clear is the only removal: it publishes no damaged_sidecar_removed entry, and a later erase leaves a new damaged entry byte-identical", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA });
    writeFileSync(at.damaged("0000000000000002"), `{"tombstones": [`);
    await clearFn()(store, { actorKind: "operator" });
    const later = at.damaged("0000000000000003");
    const body = `{"tombstones": [{"record": {"id": "${ana.id}", "content": "${ANA}"`;
    writeFileSync(later, body);
    await verifiablyDeleteMemory(at.open(), ana.id, FAST);
    expect(readFileSync(later, "utf8"), "an erase leaves a damaged entry the operator has not cleared").toBe(body);
    expect(removedEntries(at.file), "no automatic removal is ever recorded").toEqual([]);
  });
});

describe("R4-I3: after a clear a verifiable erase can verify", () => {
  it("is not verified while a damaged entry exists, and verified once the operator cleared it", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA });
    const bo = await store.put({ ...base, content: BO });
    writeFileSync(at.damaged("0000000000000004"), `{"tombstones": [{"record": {"content": "${CY}"`);
    const first = await verifiablyDeleteMemory(at.open(), ana.id, FAST);
    expect(first.verified, "a damaged entry blocks a verified receipt").toBe(false);
    expect(first.physicalResidual).toBe(true);
    expect(await clearFn()(store, { actorKind: "operator" })).toEqual({ count: 1, cleared: 1 });
    const second = await verifiablyDeleteMemory(at.open(), bo.id, FAST);
    expect(second.verified, "no damaged entry is left").toBe(true);
    expect(second.physicalResidual).toBe(false);
  });
});

describe("R4-I3: only the raw file store is accepted", () => {
  async function planted() {
    const at = await fresh();
    const store = at.open();
    await store.put({ ...base, orgId: "org-a", content: ANA } as never);
    writeFileSync(at.damaged("0000000000000005"), `{"tombstones": [{"record": {"content": "${BO}"`);
    return { at, store };
  }
  const survives = async (at: { dir: string }) => expect(await damagedNames(at.dir), "a rejected call removes nothing").toHaveLength(1);

  it("rejects a tenant view with an Error and removes nothing", async () => {
    const { at, store } = await planted();
    const view = createTenantScopedMemoryStore(store as never, tenant, { tenancy: "multi-tenant" });
    const fn = clearFn();
    await expect(fn(view as never, { actorKind: "operator" })).rejects.toBeInstanceOf(Error);
    await survives(at);
    expect(clearedEntries(at.file)).toEqual([]);
  });

  it("rejects a Proxy wrapped around the raw store, and removes nothing", async () => {
    const { at, store } = await planted();
    const proxy = new Proxy(store, {});
    const fn = clearFn();
    await expect(fn(proxy as never, { actorKind: "operator" })).rejects.toBeInstanceOf(Error);
    await survives(at);
    expect(clearedEntries(at.file)).toEqual([]);
  });

  it("rejects an in-memory store, and removes nothing", async () => {
    const { at } = await planted();
    const fn = clearFn();
    await expect(fn(new InMemoryMemoryStore() as never, { actorKind: "operator" })).rejects.toBeInstanceOf(Error);
    await survives(at);
  });

  it("rejects a non-store object, including one that only carries a filePath to the store dir, and removes nothing", async () => {
    const { at } = await planted();
    const fn = clearFn();
    for (const stranger of [{}, null, undefined, "memory.json", 7, { filePath: at.file }, Object.create({ filePath: at.file })]) {
      await expect(fn(stranger as never, { actorKind: "operator" }), `a ${stranger === null ? "null" : typeof stranger} is no store`).rejects.toBeInstanceOf(Error);
    }
    await survives(at);
  });

  it("rejects an actor kind other than operator and service, and removes nothing", async () => {
    const { at, store } = await planted();
    const fn = clearFn();
    await expect(fn(store, { actorKind: "tenant" as never })).rejects.toBeInstanceOf(Error);
    await expect(fn(store, {} as never)).rejects.toBeInstanceOf(Error);
    await survives(at);
    expect(clearedEntries(at.file)).toEqual([]);
  });
});

describe("R4-I3: no tenant view and no model tool exposes the clear", () => {
  it("a tenant view carries no member named like clear, quarantine or damaged", async () => {
    const at = await fresh();
    const store = at.open();
    const view = createTenantScopedMemoryStore(store as never, tenant, { tenancy: "multi-tenant" });
    const names = new Set<string>();
    for (let object: object | null = view; object && object !== Object.prototype; object = Object.getPrototypeOf(object)) for (const name of Reflect.ownKeys(object)) if (typeof name === "string") names.add(name);
    const offending = [...names].filter((name) => /clear|quarantine|damaged/i.test(name));
    expect(offending, "a tenant view has no operator quarantine member").toEqual([]);
  });

  it("no tool definition source names the clear, a clear tool or a quarantine tool", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const root = path.resolve(here, "..", "..");
    const candidates = [
      path.join(root, "core", "src", "memory-tools.ts"),
      path.join(root, "cli", "src", "chat", "memory-tools.ts"),
      path.join(root, "cli", "src", "chat", "memory-status-tool.ts"),
      path.join(root, "cli", "src", "chat", "memory-operator.ts"),
      ...readdirSync(path.join(root, "core", "src")).filter((name) => /^anthropic-memory-tool.*\.ts$/.test(name) && !name.endsWith(".test.ts")).map((name) => path.join(root, "core", "src", name))
    ].filter((file) => existsSync(file));
    expect(candidates.length, "the tool sources were found").toBeGreaterThan(2);
    for (const file of candidates) {
      const source = readFileSync(file, "utf8");
      expect(source, `${path.basename(file)} does not reference clearDamagedSidecars`).not.toContain("clearDamagedSidecars");
      expect(/name:\s*["'`][a-z_]*(clear|quarantine)[a-z_]*["'`]/i.test(source), `${path.basename(file)} defines no tool named like clear or quarantine`).toBe(false);
    }
  });
});

async function damagedSidecarsPresentOf(store: object): Promise<boolean> {
  return presentFn()(store);
}
