/**
 * The absent-or-live decision of an erase is taken inside the file lock, on the document merged from disk: an erase whose
 * cache still held the id, while another writer deleted it before the erase took the lock, still tombstones the id (for a
 * caller allowed to erase any record), so a backup taken before that delete cannot restore it.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
const NO_LEGS = { embedder: null } as const;
const ERASURE_CANARY = "Ana's locker code is 4417";
const BO = { orgId: "org-b", ownerId: "bo" } as const;

/** Runs `between` once, after `store`'s erase read its cache and before it takes the file lock. */
function beforeNextLock(store: FileMemoryStore, between: () => Promise<unknown>): void {
  const holder = store as unknown as { flush: (...args: unknown[]) => Promise<unknown> };
  const original = holder.flush.bind(store);
  let ran = false;
  holder.flush = async (...args: unknown[]) => {
    if (!ran) {
      ran = true;
      await between();
    }
    return await original(...args);
  };
}

async function twoHandles(options: { readonly tenancy?: "multi-tenant" } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-erase-in-lock-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { a: new FileMemoryStore(file, { ...NO_LEGS, ...options }), b: new FileMemoryStore(file, { ...NO_LEGS, ...options }) };
}

describe("an erase decides absent or live inside the file lock", () => {
  it("tombstones an id another writer deleted while the erase waited for the lock", async () => {
    const { a, b } = await twoHandles();
    const x = await a.put({ kind: "note", scope: "workspace", workspaceId: "ws", tags: [], importance: 0.5, content: ERASURE_CANARY });
    const backup = await a.exportSnapshot();
    expect((await a.list()).map((record) => record.id)).toContain(x.id); // A's cache holds X
    beforeNextLock(a, async () => expect(await b.delete(x.id)).toBe(true)); // B deletes X before A's erase takes the lock
    expect(await a.delete(x.id, { redactContent: true })).toBe(false);
    expect(await a.erasedIds()).toEqual([x.id]);
    expect(await b.erasedIds()).toEqual([x.id]);
    await expect(a.restoreSnapshot(backup)).rejects.toThrow(/erased/);
    expect((await a.list()).map((record) => record.id)).not.toContain(x.id);
  });

  it("verifiablyDeleteMemory racing an ordinary delete still leaves the id on the erased list", async () => {
    const { a, b } = await twoHandles();
    const x = await a.put({ kind: "note", scope: "workspace", workspaceId: "ws", tags: [], importance: 0.5, content: ERASURE_CANARY });
    await a.list();
    beforeNextLock(a, async () => await b.delete(x.id));
    await verifiablyDeleteMemory(a, x.id, { verifyAttempts: 1, verifyRetryDelayMs: 0 });
    expect(await b.erasedIds()).toEqual([x.id]);
  });

  it("an identity-scoped erase whose own record was deleted meanwhile does not tombstone it", async () => {
    const { a, b } = await twoHandles({ tenancy: "multi-tenant" });
    const x = await a.put({ kind: "note", scope: "user", ...BO, tags: [], importance: 0.5, content: ERASURE_CANARY });
    await a.list(undefined, { identity: BO });
    const before = (await new FileMemoryStore((a as unknown as { filePath: string }).filePath, NO_LEGS).listOperations()).length;
    beforeNextLock(a, async () => await b.delete(x.id, { identity: BO }));
    expect(await a.delete(x.id, { redactContent: true, identity: BO })).toBe(false);
    expect(await a.erasedIds()).toEqual([]);
    expect((await new FileMemoryStore((a as unknown as { filePath: string }).filePath, NO_LEGS).listOperations()).length).toBe(before + 1); // B's delete only
  });
});
