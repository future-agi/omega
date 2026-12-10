/**
 * S4b (L3, ruled 2026-10-21: fail closed) for the two record stores in core: `SqliteMemoryStore`, on a real SQLite
 * file, which keeps an operation log, and `VertexVectorSearchMemoryStore`, on the in-process fake of the Vertex AI
 * Vector Search service, which keeps none. An identity that names an owner, workspace, agent or session but no
 * organization is refused with `MemoryScopeError` (first named `MemoryDeleteScopeError`) naming the missing `orgId`, and deletes nothing: before S4b,
 * `{ ownerId: "ada" }` deleted ada's note in acme and in globex. A record that names no organization is no identity's
 * own. `allTenants: true` is the platform administrator's delete across organizations: the SQLite store takes it
 * with an actor and records the actor and the count on the `record.delete` entry; the Vertex store refuses it.
 * `packages/memory/src/memory-delete-org-scope.test.ts` runs the same attack over the memory package's stores.
 * This is the `multi-tenant` rule, so both stores here are opened with `tenancy: "multi-tenant"`;
 * `memory-delete-tenancy-mode.test.ts` covers the `single-org` default and a store reopened in the other mode.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import type { MemoryDeleteOptions, MemoryScopeIdentity, MemoryStore } from "@omega/memory/stores";
import { createMemoryRecord as mintRecordAsPut, memorySnapshotBundleFingerprint as fingerprintOfBundle, type MemorySnapshotBundle as AdministratorBundle } from "@omega/memory/stores";
import { VertexVectorSearchMemoryStore } from "./memory-vertex-vector-search.js";
import { createVertexVectorSearchFakeService } from "./memory-vertex-vector-search-fake.js";
import { SqliteMemoryStore } from "./sqlite.js";
import type { MemoryRecord } from "./types.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
type Operation = { kind: string; memoryId?: string; actorUserId?: string; metadata?: unknown };

const base = { tags: ["s4b"], importance: 0.5 };
const CORPUS: readonly RecordInput[] = [
  { ...base, scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME user note" },
  { ...base, scope: "user", ownerId: "ada", orgId: "globex", content: "ADA-GLOBEX user note" },
  { ...base, scope: "agent", agentId: "bot", orgId: "acme", workspaceId: "wsA", content: "BOT-ACME agent note" },
  { ...base, scope: "agent", agentId: "bot", orgId: "globex", content: "BOT-GLOBEX agent note" },
  { ...base, scope: "session", sessionId: "s1", ownerId: "ada", orgId: "acme", content: "S1-ADA-ACME session note" },
  { ...base, scope: "user", ownerId: "ada", content: "ADA-NO-ORG user note" },
  { ...base, scope: "global", content: "SHARED handbook" }
];

/**
 * A `multi-tenant` store's `put` refuses a record that names no `orgId`, so a corpus holding such records is
 * seeded as the platform administrator: on a `multi-tenant` store each record is minted as `put` mints it, then written with
 * the store's exact write (`putExact`, Vertex) or one snapshot restore (the in-memory and SQLite stores).
 */
async function putAllAsAdministrator(
  store: { put(input: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">): Promise<MemoryRecord> },
  inputs: ReadonlyArray<Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">>
): Promise<MemoryRecord[]> {
  const written: MemoryRecord[] = [];
  if ((store as { readonly tenancy?: unknown }).tenancy !== "multi-tenant") {
    for (const input of inputs) written.push(await store.put(input));
    return written;
  }
  const records = inputs.map((input) => mintRecordAsPut(input) as MemoryRecord);
  const exact = (store as { putExact?: (given: MemoryRecord) => Promise<MemoryRecord> }).putExact;
  if (typeof exact === "function") {
    for (const record of records) written.push(await exact.call(store, record));
    return written;
  }
  const snapshots = store as unknown as { exportSnapshot(): Promise<AdministratorBundle>; restoreSnapshot(bundle: AdministratorBundle): Promise<unknown> };
  const bundle = await snapshots.exportSnapshot();
  const all = [...bundle.records, ...records];
  // A restore places records in the organizations they name only from a bundle whose sha256-v3
  // fingerprint covers each orgId, so the administrator's seed is sealed as one.
  const sealed = { ...bundle, records: all, fingerprintVersion: "sha256-v3" as const };
  await snapshots.restoreSnapshot({ ...sealed, fingerprint: fingerprintOfBundle(sealed) });
  return records;
}

async function seeded(store: MemoryStore): Promise<MemoryStore> {
  await putAllAsAdministrator(store, CORPUS);
  return store;
}

const factories: ReadonlyArray<{ readonly name: string; readonly logged: boolean; create(): Promise<MemoryStore> }> = [
  {
    name: "SqliteMemoryStore",
    logged: true,
    create: async () => {
      const dir = mkdtempSync(join(tmpdir(), "omega-core-delete-org-scope-"));
      dirs.push(dir);
      return seeded(await SqliteMemoryStore.open(join(dir, "memory.db"), { tenancy: "multi-tenant" }));
    }
  },
  {
    name: "VertexVectorSearchMemoryStore (fake service)",
    logged: false,
    create: async () => {
      const fake = createVertexVectorSearchFakeService();
      return seeded(
        await VertexVectorSearchMemoryStore.open({
          indexName: fake.indexName,
          endpointName: fake.endpointName,
          deployedIndexId: fake.deployedIndexId,
          queryBaseUrl: fake.queryBaseUrl,
          vectorDimensions: fake.dimensions,
          transport: fake.transport,
          embedder: null,
          tenancy: "multi-tenant"
        })
      );
    }
  }
];

const byContent = async (store: MemoryStore, content: string): Promise<MemoryRecord> => {
  const found = (await store.list(undefined, { allTenants: true })).find((record) => record.content === content); // the administrator's read
  if (found === undefined) throw new Error(`no record "${content}"`);
  return found;
};
// These stores are multi-tenant, which refuses a list with no identity (ruling on calls with no identity): the administrator says so.
const contents = async (store: MemoryStore): Promise<string[]> => (await store.list(undefined, { allTenants: true })).map((record) => record.content).sort();
const as = (identity: MemoryScopeIdentity): MemoryDeleteOptions => ({ identity });
const deletes = async (store: MemoryStore): Promise<Operation[]> =>
  (await (store as unknown as { listOperations(): Promise<Operation[]> }).listOperations()).filter((entry) => entry.kind === "record.delete");

async function refused(call: Promise<unknown>, message: RegExp, label: string): Promise<void> {
  await expect(call, label).rejects.toMatchObject({ name: "MemoryScopeError", code: "MEMORY_SCOPE" });
  await expect(call, label).rejects.toThrow(message);
}

describe.each(factories)("a delete whose identity names no organization is refused: $name", (factory) => {
  it("L3: { ownerId: 'ada' } with no org deletes neither of ada's notes; nor do the other ids below the organization", async () => {
    const store = await factory.create();
    const before = await contents(store);
    const cases: ReadonlyArray<readonly [MemoryScopeIdentity, readonly string[]]> = [
      [{ ownerId: "ada" }, ["ADA-ACME user note", "ADA-GLOBEX user note", "ADA-NO-ORG user note"]],
      [{ ownerId: "ada", orgId: "" }, ["ADA-ACME user note", "ADA-GLOBEX user note"]],
      [{ agentId: "bot" }, ["BOT-ACME agent note", "BOT-GLOBEX agent note"]],
      [{ sessionId: "s1", ownerId: "ada" }, ["S1-ADA-ACME session note"]]
    ];
    for (const [identity, targets] of cases) {
      for (const target of targets) {
        const record = await byContent(store, target);
        await refused(store.delete(record.id, as(identity)), /orgId/, `${JSON.stringify(identity)} ${target}`);
      }
      await refused(store.delete("mem_does_not_exist", as(identity)), /orgId/, `${JSON.stringify(identity)} unknown id`);
    }
    expect(await contents(store)).toEqual(before);
  });

  it("the positive twins: with the org, ada deletes her acme note only; a record that names no org is kept", async () => {
    const store = await factory.create();
    const acme = { ownerId: "ada", orgId: "acme" };
    expect(await store.delete((await byContent(store, "ADA-GLOBEX user note")).id, as(acme))).toBe(false);
    expect(await store.delete((await byContent(store, "ADA-NO-ORG user note")).id, as(acme))).toBe(false);
    expect(await store.delete((await byContent(store, "ADA-ACME user note")).id, as(acme))).toBe(true);
    expect(await store.delete((await byContent(store, "BOT-ACME agent note")).id, as({ agentId: "bot", orgId: "acme" }))).toBe(true);
    expect(await contents(store)).toEqual(
      CORPUS.map((input) => input.content)
        .filter((content) => content !== "ADA-ACME user note" && content !== "BOT-ACME agent note")
        .sort()
    );
  });
});

describe("allTenants: true on SqliteMemoryStore, which keeps an operation log", () => {
  const ADMIN = { userId: "platform-admin@example.com" } as const;
  it("without the flag both organizations are untouched; with it ada's notes go, each audited with the actor and the count", async () => {
    const store = await factories[0]!.create();
    const ada = ["ADA-ACME user note", "ADA-GLOBEX user note", "ADA-NO-ORG user note"];
    const records = await Promise.all(ada.map((content) => byContent(store, content)));
    const before = await contents(store);
    const logged = (await deletes(store)).length;
    for (const record of records) {
      await refused(store.delete(record.id, { identity: { ownerId: "ada" }, actor: ADMIN }), /orgId/, record.content);
    }
    await refused(store.delete(records[0]!.id, { identity: { ownerId: "ada" }, allTenants: true }), /actor/, "no actor");
    expect(await contents(store)).toEqual(before);
    expect(await store.delete((await byContent(store, "SHARED handbook")).id, { identity: { ownerId: "ada" }, allTenants: true, actor: ADMIN })).toBe(false);
    for (const record of records) {
      expect(await store.delete(record.id, { identity: { ownerId: "ada" }, allTenants: true, actor: ADMIN }), record.content).toBe(true);
    }
    expect(await contents(store)).toEqual(before.filter((content) => !ada.includes(content)));
    const audit = (await deletes(store)).slice(logged);
    expect(audit.map((entry) => entry.memoryId)).toEqual(records.map((record) => record.id));
    for (const entry of audit) {
      expect(entry).toMatchObject({ actorUserId: ADMIN.userId, metadata: { allTenants: true, deletedCount: 1, identity: { ownerId: "ada" } } });
    }
  });
});

describe("allTenants: true on VertexVectorSearchMemoryStore, which keeps no operation log, is refused", () => {
  it("ada's notes stay in both organizations", async () => {
    const store = await factories[1]!.create();
    const before = await contents(store);
    for (const target of ["ADA-ACME user note", "ADA-GLOBEX user note"]) {
      const record = await byContent(store, target);
      await refused(
        store.delete(record.id, { identity: { ownerId: "ada" }, allTenants: true, actor: { userId: "platform-admin" } }),
        /operation log/,
        target
      );
    }
    expect(await contents(store)).toEqual(before);
  });
});
