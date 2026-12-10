/**
 * A delete reads its options once (S4b verification, L3), on core's two record stores: `SqliteMemoryStore`, which keeps
 * an operation log, and `VertexVectorSearchMemoryStore` on its in-process fake service, which keeps none. The gate decides
 * from one frozen snapshot of `allTenants`, `actor` and `identity`, and the SQLite store writes its `record.delete` entry
 * from that snapshot, so a getter cannot answer the check one way and the audit, or the ownership test, another.
 * `packages/memory/src/memory-delete-options-read-once.test.ts` runs the same attacks on the memory package's stores.
 * Each test uses only what existed before the fix, so it runs, and fails, on the old code too.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import type { MemoryDeleteOptions, MemoryScopeIdentity, MemoryStore } from "@omega/memory/stores";
import { VertexVectorSearchMemoryStore } from "./memory-vertex-vector-search.js";
import { createVertexVectorSearchFakeService } from "./memory-vertex-vector-search-fake.js";
import { SqliteMemoryStore } from "./sqlite.js";
import type { MemoryRecord } from "./types.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
type Operation = { kind: string; memoryId?: string; actorUserId?: string; metadata?: Record<string, unknown> };
const base = { tags: ["read-once"], importance: 0.5 };
const CORPUS: readonly RecordInput[] = [
  { ...base, scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME user note" },
  { ...base, scope: "user", ownerId: "ada", orgId: "globex", content: "ADA-GLOBEX user note" },
  { ...base, scope: "user", ownerId: "bob", orgId: "acme", content: "BOB-ACME user note" }
];
async function seeded(store: MemoryStore): Promise<MemoryStore> {
  for (const input of CORPUS) await store.put(input);
  return store;
}
const sqlite = async (): Promise<MemoryStore> => {
  const dir = mkdtempSync(join(tmpdir(), "omega-core-read-once-"));
  dirs.push(dir);
  return seeded(await SqliteMemoryStore.open(join(dir, "memory.db")));
};
const vertex = async (): Promise<MemoryStore> => {
  const fake = createVertexVectorSearchFakeService();
  return seeded(
    await VertexVectorSearchMemoryStore.open({
      indexName: fake.indexName,
      endpointName: fake.endpointName,
      deployedIndexId: fake.deployedIndexId,
      queryBaseUrl: fake.queryBaseUrl,
      vectorDimensions: fake.dimensions,
      transport: fake.transport,
      embedder: null
    })
  );
};
const byContent = async (store: MemoryStore, content: string): Promise<MemoryRecord> => {
  const found = (await store.list()).find((record) => record.content === content);
  if (found === undefined) throw new Error(`no record "${content}"`);
  return found;
};
const contents = async (store: MemoryStore): Promise<string[]> => (await store.list()).map((record) => record.content).sort();
const deleteEntry = async (store: MemoryStore, id: string): Promise<Operation | undefined> =>
  (await (store as unknown as { listOperations(): Promise<Operation[]> }).listOperations()).find(
    (entry) => entry.kind === "record.delete" && entry.memoryId === id
  );
function flipping<T>(times: number, first: T, then: T): { readonly reads: { count: number }; read(): T } {
  const reads = { count: 0 };
  return {
    reads,
    read: () => {
      reads.count += 1;
      return reads.count <= times ? first : then;
    }
  };
}

describe("SqliteMemoryStore: a delete across organizations reads its options once", () => {
  it("an allTenants getter that answers true and then false: the record goes, and its entry carries the audit marker and the actor", async () => {
    const store = await sqlite();
    const target = await byContent(store, "ADA-GLOBEX user note");
    const allTenants = flipping(1, true, false);
    const options = {
      identity: { ownerId: "ada" },
      actor: { userId: "dpo@platform" },
      get allTenants() {
        return allTenants.read();
      }
    } as MemoryDeleteOptions;
    expect(await store.delete(target.id, options)).toBe(true);
    expect(await deleteEntry(store, target.id)).toMatchObject({
      actorUserId: "dpo@platform",
      metadata: { allTenants: true, deletedCount: 1, identity: { ownerId: "ada" } }
    });
    expect(allTenants.reads.count).toBe(1);
  });

  it("an actor getter, or an actor's userId getter, that answers the administrator and then nobody: the entry names the administrator", async () => {
    const store = await sqlite();
    const first = await byContent(store, "ADA-GLOBEX user note");
    const actor = flipping<{ userId: string } | undefined>(1, { userId: "dpo@platform" }, undefined);
    const options = {
      identity: { ownerId: "ada" },
      allTenants: true,
      get actor() {
        return actor.read();
      }
    } as MemoryDeleteOptions;
    expect(await store.delete(first.id, options)).toBe(true);
    expect(await deleteEntry(store, first.id)).toMatchObject({ actorUserId: "dpo@platform", metadata: { allTenants: true } });
    expect(actor.reads.count).toBe(1);

    const second = await byContent(store, "ADA-ACME user note");
    const userId = flipping(1, "dpo@platform", "");
    const named = {
      get userId() {
        return userId.read();
      }
    };
    expect(await store.delete(second.id, { identity: { ownerId: "ada" }, allTenants: true, actor: named })).toBe(true);
    expect((await deleteEntry(store, second.id))?.actorUserId).toBe("dpo@platform");
    expect(userId.reads.count).toBe(1);
  });

  it("an identity getter that answers ada and then bob: the entry records ada, the filter the delete used", async () => {
    const store = await sqlite();
    const target = await byContent(store, "ADA-GLOBEX user note");
    const identity = flipping<MemoryScopeIdentity>(1, { ownerId: "ada" }, { ownerId: "bob" });
    const options = {
      allTenants: true,
      actor: { userId: "dpo@platform" },
      get identity() {
        return identity.read();
      }
    } as MemoryDeleteOptions;
    expect(await store.delete(target.id, options)).toBe(true);
    expect((await deleteEntry(store, target.id))?.metadata).toMatchObject({ identity: { ownerId: "ada" } });
    expect(identity.reads.count).toBe(1);
  });
});

describe.each([
  ["SqliteMemoryStore", sqlite],
  ["VertexVectorSearchMemoryStore (fake service)", vertex]
] as const)("%s: a tenant's delete reads its identity once", (_name, create) => {
  it("an orgId getter that answers acme to the organization check and globex afterwards does not delete ada's globex note", async () => {
    const store = await create();
    const target = await byContent(store, "ADA-GLOBEX user note");
    const before = await contents(store);
    const orgId = flipping(2, "acme", "globex");
    const identity = {
      ownerId: "ada",
      get orgId() {
        return orgId.read();
      }
    } as MemoryScopeIdentity;
    expect(await store.delete(target.id, { identity })).toBe(false);
    expect(await contents(store)).toEqual(before);
    expect(orgId.reads.count).toBe(1);
  });

  it("an identity getter that answers bob in acme to the first look and ada in globex afterwards does not delete ada's globex note", async () => {
    const store = await create();
    const target = await byContent(store, "ADA-GLOBEX user note");
    const before = await contents(store);
    const identity = flipping<MemoryScopeIdentity>(1, { ownerId: "bob", orgId: "acme" }, { ownerId: "ada", orgId: "globex" });
    const options = {
      get identity() {
        return identity.read();
      }
    } as MemoryDeleteOptions;
    expect(await store.delete(target.id, options)).toBe(false);
    expect(await contents(store)).toEqual(before);
    expect(identity.reads.count).toBe(1);
  });
});
