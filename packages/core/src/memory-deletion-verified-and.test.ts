import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createTenantScopedMemoryStore, FileMemoryStore, verifiablyDeleteMemory, type MemoryDeletionReceipt, type MemoryOperation, type MemoryStore } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// fi-security (SQLite on the durability FINAL): `verified` on the receipt of `verifiablyDeleteMemory` is the AND of both lines. The durability
// line (r6) lists every store residual reason (a damaged tombstone sidecar, a store temp) as `physicalResidual` with `physicalResidualReasons`;
// the SQLite line finds an erasure residual in the operation log of the erased record's own tenant and scope (`memoryOperationHasErasureResidual`)
// as `auditContentResidual`. Either one alone keeps the receipt unverified; with neither, it is verified. The tenant-view cases reach the
// view's own erasure check; the direct cases reach the connector branch of `verifiablyDeleteMemory` itself, where a snapshot version ref
// (the erased id with its tags, no content) is a residual only `memoryOperationHasErasureResidual` reports.
// Synthetic fixtures (Ana, Cy); canaries ERASURE_CANARY_<n>; no network.

const ANA = "Ana waters the ferns ERASURE_CANARY_81";
const tenantA = { orgId: "org-a", ownerId: "owner-a" };
const options = { tenancy: "multi-tenant" as const };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const DAMAGED = "memory.json.tombstones.json.damaged-0123456789abcdef";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
async function freshDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omega-verified-and-"));
  dirs.push(dir);
  return dir;
}

/** The receipt fields both lines write, so a failure names the line that held. */
const lines = (receipt: MemoryDeletionReceipt) => ({
  verified: receipt.verified,
  auditContentResidual: receipt.auditContentResidual,
  physicalResidual: receipt.physicalResidual,
  physicalResidualReasons: receipt.physicalResidualReasons
});

type Residual = "damaged sidecar" | "op-log copy";
/** Ana's erase on a file store (through Ana's tenant view), with the residuals asked for planted first. */
async function fileErase(residuals: readonly Residual[]): Promise<MemoryDeletionReceipt> {
  const dir = await freshDir();
  const store = new FileMemoryStore(join(dir, "memory.json"), { embedder: null, encryption: false } as unknown as ConstructorParameters<typeof FileMemoryStore>[1]);
  const view = createTenantScopedMemoryStore(store as unknown as MemoryStore, tenantA, options);
  const ana = await view.put({ ...tenantA, scope: "user", content: ANA, tags: [], importance: 0.5 });
  await view.put({ ...tenantA, scope: "user", content: "Cy keeps a plain note", tags: [], importance: 0.5 });
  if (residuals.includes("op-log copy")) await view.put({ ...tenantA, scope: "user", content: "A summary of Ana", tags: [], importance: 0.5, metadata: { derived: { id: ana.id, content: `${ANA} (summary)` } } });
  if (residuals.includes("damaged sidecar")) await writeFile(join(dir, DAMAGED), `{"version": 1, "tombstones": [{"record": {"id": "${ana.id}"`, { mode: 0o600 });
  return await verifiablyDeleteMemory(view, ana.id, FAST);
}

/** Ana's erase on a SQLite store (through Ana's tenant view), with an in-scope derived copy in the operation log when asked. */
async function sqliteErase(opLogCopy: boolean): Promise<MemoryDeletionReceipt> {
  const dir = await freshDir();
  const store = await SqliteMemoryStore.open(join(dir, "mem.db"), options);
  try {
    const view = createTenantScopedMemoryStore(store, tenantA, options);
    const ana = await view.put({ ...tenantA, scope: "user", content: ANA, tags: [], importance: 0.5 });
    await view.put({ ...tenantA, scope: "user", content: "Cy keeps a plain note", tags: [], importance: 0.5 });
    if (opLogCopy) await view.put({ ...tenantA, scope: "user", content: "A summary of Ana", tags: [], importance: 0.5, metadata: { derived: { id: ana.id, content: `${ANA} (summary)` } } });
    return await verifiablyDeleteMemory(view, ana.id, FAST);
  } finally { store.close(); }
}

/** A snapshot entry that still holds a version ref of `id` (its tags, no content), as a store that left the ref behind keeps it. */
const versionRef = (id: string): MemoryOperation => ({
  id: "memop_planted_ref", kind: "snapshot.create", createdAt: "2026-11-25T00:00:00.000Z", after: { id: "snap_planted", records: [{ id, tags: ["ERASURE_CANARY_82"] }] }
}) as unknown as MemoryOperation;

/** The store itself (a connector), whose operation log also lists a version ref of `refOf()` when one is given. */
function withLoggedRef<T extends object>(store: T, refOf: () => string | undefined): T {
  return new Proxy(store, { get(inner, key) {
    const value = Reflect.get(inner, key, inner);
    if (key === "listOperations") return async (...args: unknown[]) => { const ops = await (value as (...a: unknown[]) => Promise<MemoryOperation[]>).apply(inner, args); const id = refOf(); return id === undefined ? ops : [...ops, versionRef(id)]; };
    return typeof value === "function" ? value.bind(inner) : value;
  } });
}

type DirectResidual = "damaged sidecar" | "version ref";
/** Ana's erase on the file store itself (no view), with the residuals asked for planted first. */
async function directFileErase(residuals: readonly DirectResidual[]): Promise<MemoryDeletionReceipt> {
  const dir = await freshDir();
  let ref: string | undefined;
  const raw = new FileMemoryStore(join(dir, "memory.json"), { embedder: null, encryption: false } as unknown as ConstructorParameters<typeof FileMemoryStore>[1]);
  const store = withLoggedRef(raw, () => ref);
  const ana = await store.put({ ownerId: "owner-a", scope: "user", content: ANA, tags: [], importance: 0.5 });
  await store.put({ ownerId: "owner-a", scope: "user", content: "Cy keeps a plain note", tags: [], importance: 0.5 });
  ref = residuals.includes("version ref") ? ana.id : "mem_another_record";
  if (residuals.includes("damaged sidecar")) await writeFile(join(dir, DAMAGED), `{"version": 1, "tombstones": [{"record": {"id": "${ana.id}"`, { mode: 0o600 });
  return await verifiablyDeleteMemory(store as unknown as MemoryStore, ana.id, FAST);
}

/** Ana's erase on the SQLite store itself (no view), with a version ref of hers in the operation log when asked. */
async function directSqliteErase(versionRefLeft: boolean): Promise<MemoryDeletionReceipt> {
  const dir = await freshDir();
  let ref: string | undefined;
  const raw = await SqliteMemoryStore.open(join(dir, "mem.db"), {});
  try {
    const store = withLoggedRef(raw, () => ref);
    const ana = await store.put({ ownerId: "owner-a", scope: "user", content: ANA, tags: [], importance: 0.5 });
    await store.put({ ownerId: "owner-a", scope: "user", content: "Cy keeps a plain note", tags: [], importance: 0.5 });
    ref = versionRefLeft ? ana.id : "mem_another_record";
    return await verifiablyDeleteMemory(store as unknown as MemoryStore, ana.id, FAST);
  } finally { raw.close(); }
}

describe("verifiablyDeleteMemory on the store itself (the connector branch): the AND of both lines", () => {
  it("neither line finds a copy (another record's version ref only): verified (file store and SQLite store)", { timeout: 60_000 }, async () => {
    expect(lines(await directFileErase([]))).toEqual({ verified: true, auditContentResidual: false, physicalResidual: false, physicalResidualReasons: undefined });
    expect(lines(await directSqliteErase(false))).toEqual({ verified: true, auditContentResidual: false, physicalResidual: false, physicalResidualReasons: undefined });
  });

  it("a damaged-sidecar residual alone: not verified, with the durability reason list", { timeout: 60_000 }, async () => {
    expect(lines(await directFileErase(["damaged sidecar"]))).toEqual({ verified: false, auditContentResidual: false, physicalResidual: true, physicalResidualReasons: ["damaged_sidecar_present"] });
  });

  it("a version ref of the erased id left in the SQLite operation log alone: not verified, no physical reason", { timeout: 60_000 }, async () => {
    expect(lines(await directSqliteErase(true))).toEqual({ verified: false, auditContentResidual: true, physicalResidual: false, physicalResidualReasons: undefined });
  });

  it("a version ref of the erased id left in a file store's operation log alone: not verified, no physical reason", { timeout: 60_000 }, async () => {
    expect(lines(await directFileErase(["version ref"]))).toEqual({ verified: false, auditContentResidual: true, physicalResidual: false, physicalResidualReasons: undefined });
  });

  it("both lines find a copy: not verified, each line reports its own", { timeout: 60_000 }, async () => {
    expect(lines(await directFileErase(["damaged sidecar", "version ref"]))).toEqual({ verified: false, auditContentResidual: true, physicalResidual: true, physicalResidualReasons: ["damaged_sidecar_present"] });
  });
});

describe("verifiablyDeleteMemory through a tenant view: verified is the AND of the durability residual reasons and the op-log erasure residual", () => {
  it("neither line finds a copy: verified (file store and SQLite store)", { timeout: 60_000 }, async () => {
    expect(lines(await fileErase([]))).toEqual({ verified: true, auditContentResidual: false, physicalResidual: false, physicalResidualReasons: undefined });
    expect(lines(await sqliteErase(false))).toEqual({ verified: true, auditContentResidual: false, physicalResidual: false, physicalResidualReasons: undefined });
  });

  it("a damaged-sidecar residual alone (op log clean): not verified, with the durability reason list", { timeout: 60_000 }, async () => {
    expect(lines(await fileErase(["damaged sidecar"]))).toEqual({ verified: false, auditContentResidual: false, physicalResidual: true, physicalResidualReasons: ["damaged_sidecar_present"] });
  });

  it("a SQLite op-log erasure residual alone (no store residual): not verified, no physical reason", { timeout: 60_000 }, async () => {
    expect(lines(await sqliteErase(true))).toEqual({ verified: false, auditContentResidual: true, physicalResidual: false, physicalResidualReasons: undefined });
  });

  it("an op-log erasure residual alone on a file store: not verified, no physical reason", { timeout: 60_000 }, async () => {
    expect(lines(await fileErase(["op-log copy"]))).toEqual({ verified: false, auditContentResidual: true, physicalResidual: false, physicalResidualReasons: undefined });
  });

  it("both lines find a copy: not verified, each line reports its own", { timeout: 60_000 }, async () => {
    expect(lines(await fileErase(["damaged sidecar", "op-log copy"]))).toEqual({ verified: false, auditContentResidual: true, physicalResidual: true, physicalResidualReasons: ["damaged_sidecar_present"] });
  });
});
