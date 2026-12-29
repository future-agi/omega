/**
 * A delete reads its options once (S4b verification, L3). The gate decides from one frozen snapshot of `allTenants`,
 * `actor` and `identity`, and the store re-checks inside its write lock, and writes its `record.delete` entry, from that
 * same snapshot. Before, each of those read the options again, so a getter could answer the gate one way and the audit
 * another: a delete across organizations landed in the log without its marker or without its actor, and an `orgId`
 * getter could pass the organization check as one organization and own the record as another.
 *
 * The attacks need only the raw store, which the administrator already holds, so they are not a privilege gain; the
 * tenant view copies the identity when it is created and passes no `allTenants`. They still have to leave a true log.
 * Each test uses only what existed before the fix, so it runs, and fails, on the old code too.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  FileMemoryStore,
  InMemoryMemoryStore,
  SqliteVectorMemoryStore,
  TrajectDbMemoryStore,
  type MemoryDeleteOptions,
  type MemoryRecord,
  type MemoryScopeIdentity,
  type MemoryStore
} from "./index.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-delete-read-once-"));
  dirs.push(dir);
  return dir;
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
type Operation = { kind: string; memoryId?: string; actorUserId?: string; actorAgentId?: string; metadata?: Record<string, unknown> };
const base = { tags: ["read-once"], importance: 0.5 };
const CORPUS: readonly RecordInput[] = [
  { ...base, scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME user note" },
  { ...base, scope: "user", ownerId: "ada", orgId: "globex", content: "ADA-GLOBEX user note" },
  { ...base, scope: "user", ownerId: "bob", orgId: "acme", content: "BOB-ACME user note" }
];
const NO_LEGS = { embedder: null, lexical: null } as const;

interface Factory {
  readonly name: string;
  /** How many times the old code read `allTenants` before the log entry: the gate, then (file) the re-check in the lock. */
  readonly checks: number;
  create(): Promise<MemoryStore>;
}
async function seeded(store: MemoryStore): Promise<MemoryStore> {
  for (const input of CORPUS) await store.put(input);
  return store;
}
const LOGGED: readonly Factory[] = [
  { name: "in-memory", checks: 1, create: () => seeded(new InMemoryMemoryStore(NO_LEGS)) },
  { name: "file", checks: 2, create: async () => seeded(new FileMemoryStore(path.join(await scratchDir(), "memory.json"), NO_LEGS)) }
];
const ALL: readonly Factory[] = [
  ...LOGGED,
  { name: "sqlite-vector (a backend driver)", checks: 1, create: async () => seeded(await SqliteVectorMemoryStore.open(path.join(await scratchDir(), "m.db"), NO_LEGS)) },
  { name: "trajectdb (a backend driver)", checks: 1, create: async () => seeded(await TrajectDbMemoryStore.open(path.join(await scratchDir(), "m.tedge"), NO_LEGS)) }
];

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
/** A value that answers `first` to its first `times` reads and `then` afterwards, counting the reads. */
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

describe.each(LOGGED)("a delete across organizations reads its options once: $name", (factory) => {
  it("an allTenants getter that answers true and then false: the record goes, and its entry carries the audit marker and the actor", async () => {
    const store = await factory.create();
    const target = await byContent(store, "ADA-GLOBEX user note");
    const allTenants = flipping(factory.checks, true, false);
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

  it("an actor getter that answers the administrator and then nobody: the entry still names the administrator", async () => {
    const store = await factory.create();
    const target = await byContent(store, "ADA-GLOBEX user note");
    const actor = flipping<{ userId: string } | undefined>(factory.checks, { userId: "dpo@platform" }, undefined);
    const options = {
      identity: { ownerId: "ada" },
      allTenants: true,
      get actor() {
        return actor.read();
      }
    } as MemoryDeleteOptions;
    expect(await store.delete(target.id, options)).toBe(true);
    expect(await deleteEntry(store, target.id)).toMatchObject({ actorUserId: "dpo@platform", metadata: { allTenants: true } });
    expect(actor.reads.count).toBe(1);
  });

  it("an actor whose userId getter answers the administrator and then an empty id: the entry records the id the gate checked", async () => {
    const store = await factory.create();
    const target = await byContent(store, "ADA-GLOBEX user note");
    const userId = flipping(factory.checks, "dpo@platform", "");
    const actor = {
      get userId() {
        return userId.read();
      }
    };
    expect(await store.delete(target.id, { identity: { ownerId: "ada" }, allTenants: true, actor })).toBe(true);
    expect((await deleteEntry(store, target.id))?.actorUserId).toBe("dpo@platform");
    expect(userId.reads.count).toBe(1);
  });

  it("an identity getter that answers ada and then bob: the record goes as ada's, and the entry records ada as the filter", async () => {
    const store = await factory.create();
    const target = await byContent(store, "ADA-GLOBEX user note");
    const identity = flipping<MemoryScopeIdentity>(factory.checks, { ownerId: "ada" }, { ownerId: "bob" });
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

describe.each(ALL)("a tenant's delete reads its identity once: $name", (factory) => {
  it("an orgId getter that answers acme to the organization check and globex afterwards does not delete ada's globex note", async () => {
    const store = await factory.create();
    const target = await byContent(store, "ADA-GLOBEX user note");
    const before = await contents(store);
    // acme for the organization check (two reads, then the file store's re-check), globex for every read after it.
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
    const store = await factory.create();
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
