/**
 * An erase (`redactContent: true`) of an id with no live record puts the id on the file store's erased list only for a
 * caller allowed to erase any record of the store: an unscoped call on a single-org store, or `allTenants: true` (with
 * its actor) on a multi-tenant store. An identity-scoped call returns false and changes nothing, and it cannot tell an
 * absent id from another tenant's existing one. A tombstone the authorized caller adds is logged as a `record.delete`.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function filePath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-erase-authority-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}
const NO_LEGS = { embedder: null } as const;
const ERASURE_CANARY = "Bo keeps the spare key under the blue pot";
const ANA = { orgId: "org-a", ownerId: "ana" } as const;
const BO = { orgId: "org-b", ownerId: "bo" } as const;
const ADMIN = { allTenants: true, actor: { userId: "cy-admin" } } as const;
const fast = { verifyAttempts: 1, verifyRetryDelayMs: 0 };

/** Counts the store's locked writes, so a test can see whether a call took the lock path. */
function countFlushes(store: FileMemoryStore): { readonly count: () => number } {
  const holder = store as unknown as { flush: (...args: unknown[]) => Promise<unknown> };
  const original = holder.flush.bind(store);
  let count = 0;
  holder.flush = async (...args: unknown[]) => {
    count += 1;
    return await original(...args);
  };
  return { count: () => count };
}

/** A multi-tenant store where Bo held a record, exported a backup, then deleted it plainly. */
async function multiTenantAfterPlainDelete() {
  const file = await filePath();
  const store = new FileMemoryStore(file, { ...NO_LEGS, tenancy: "multi-tenant" });
  const admin = new FileMemoryStore(file, NO_LEGS); // a single-org handle to the same data: the administrator
  const held = await store.put({ kind: "note", scope: "user", ...BO, tags: [], importance: 0.5, content: ERASURE_CANARY });
  const backup = await admin.exportSnapshot();
  expect(await store.delete(held.id, { identity: BO })).toBe(true);
  return { file, store, admin, held, backup };
}

describe("an erase of an absent id needs authority over every record of the store", () => {
  it("a multi-tenant caller for another organization cannot put an absent id on the erased list", async () => {
    const { store, admin, held, backup } = await multiTenantAfterPlainDelete();
    const before = (await admin.listOperations()).length;
    expect(await store.delete(held.id, { redactContent: true, identity: ANA })).toBe(false);
    expect(await store.erasedIds()).toEqual([]);
    expect((await admin.listOperations()).length).toBe(before);
    const receipt = await verifiablyDeleteMemory(createAnaView(store), held.id, fast);
    expect(receipt.deleted).toBe(false);
    expect(await store.erasedIds()).toEqual([]);
    expect((await admin.listOperations()).length).toBe(before);
    await admin.restoreSnapshot(backup); // Bo's backup still restores
    expect((await admin.list()).map((record) => record.id)).toContain(held.id);
  });

  it("a single-org identity-scoped caller cannot put an absent id on the erased list", async () => {
    const file = await filePath();
    const store = new FileMemoryStore(file, NO_LEGS);
    await store.put({ kind: "note", scope: "workspace", workspaceId: "ws", tags: [], importance: 0.5, content: "seed" });
    const before = (await store.listOperations()).length;
    expect(await store.delete("mem_never_held", { redactContent: true, identity: { ownerId: "ana" } })).toBe(false);
    expect(await store.erasedIds()).toEqual([]);
    expect((await store.listOperations()).length).toBe(before);
  });

  it("an allTenants administrator's erase of an absent id tombstones it and logs one record.delete", async () => {
    const { store, admin, held } = await multiTenantAfterPlainDelete();
    const before = await admin.listOperations();
    expect(await store.delete(held.id, { redactContent: true, ...ADMIN })).toBe(false);
    expect(await store.erasedIds()).toEqual([held.id]);
    const afterFirst = (await admin.listOperations()).slice(before.length);
    // The erase also scrubs the record's copy out of the log's snapshot entry in the same publish; that rewrite changes a digest of the keyed chain,
    // so the publish carries one value-free chain re-anchor entry (memory-chain-reanchor.ts) after the erase's own entry.
    const added = afterFirst.filter((operation) => operation.metadata?.op !== "chain_reanchor");
    expect(afterFirst.length - added.length).toBeLessThanOrEqual(1);
    expect(added.map((operation) => operation.kind)).toEqual(["record.delete"]);
    const holding = (await admin.listOperations()).filter((operation) => JSON.stringify(operation).includes(ERASURE_CANARY)); // 0537f419 V3 + f3235d83: the plainly deleted id holds no place, so its own entries are counted, never written; no other entry holds the text
    expect(holding.length).toBeGreaterThan(0);
    expect(holding.every((operation) => operation.memoryId === held.id && before.some((earlier) => JSON.stringify(earlier) === JSON.stringify(operation)))).toBe(true);
    const [entry] = added;
    expect(entry?.memoryId).toBe(held.id);
    expect(entry?.actorUserId).toBe("cy-admin");
    expect(entry?.metadata).toMatchObject({ allTenants: true });
    expect(entry?.before).toBeUndefined();
    expect(entry?.after).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain(ERASURE_CANARY);
    expect(await store.delete(held.id, { redactContent: true, ...ADMIN })).toBe(false); // already listed: no second entry
    expect((await admin.listOperations()).length).toBe(before.length + afterFirst.length);
  });

  it("an unscoped single-org erase of an absent id tombstones it and logs one record.delete without content", async () => {
    const store = new FileMemoryStore(await filePath(), NO_LEGS);
    const before = (await store.listOperations()).length;
    expect(await store.delete("mem_never_held", { redactContent: true, actor: { userId: "dpo" } })).toBe(false);
    expect(await store.erasedIds()).toEqual(["mem_never_held"]);
    const added = (await store.listOperations()).slice(before);
    expect(added.map((operation) => [operation.kind, operation.memoryId, operation.actorUserId, operation.before])).toEqual([
      ["record.delete", "mem_never_held", "dpo", undefined]
    ]);
  });

  it("an identity-scoped caller gets the same answer for an absent id and another tenant's existing id", async () => {
    const file = await filePath();
    const store = new FileMemoryStore(file, { ...NO_LEGS, tenancy: "multi-tenant" });
    const admin = new FileMemoryStore(file, NO_LEGS);
    const foreign = await store.put({ kind: "note", scope: "user", ...BO, tags: [], importance: 0.5, content: ERASURE_CANARY });
    const flushes = countFlushes(store);
    const outcome = async (id: string) => {
      const bytes = await readFile(file, "utf8");
      const operations = (await admin.listOperations()).length;
      const flushed = flushes.count();
      let error: unknown;
      let result: unknown;
      try {
        result = await store.delete(id, { redactContent: true, identity: ANA });
      } catch (caught) {
        error = caught;
      }
      return {
        result, error: error === undefined ? undefined : String(error),
        fileChanged: (await readFile(file, "utf8")) !== bytes,
        operationsAdded: (await admin.listOperations()).length - operations,
        flushes: flushes.count() - flushed,
        erased: await store.erasedIds()
      };
    };
    const absent = await outcome("mem_never_held");
    const existing = await outcome(foreign.id);
    expect(absent).toEqual(existing);
    // The recoverable-tombstone erase takes one locked step for either miss (a restore may have parked or moved the id) and aborts it
    // before anything is published: one aborted flush each, the same for both, and the file is unchanged.
    expect(absent).toEqual({ result: false, error: undefined, fileChanged: false, operationsAdded: 0, flushes: 1, erased: [] });
  });
});

/** Ana's tenant view over the multi-tenant store: every call carries her identity. */
function createAnaView(store: FileMemoryStore) {
  return {
    list: async () => await store.list(undefined, { identity: ANA }),
    put: store.put.bind(store),
    search: store.search.bind(store),
    delete: async (id: string, options?: { readonly redactContent?: boolean }) => await store.delete(id, { ...options, identity: ANA })
  } as unknown as FileMemoryStore;
}
