/**
 * The explicit tenancy mode on core's two record stores:
 * `SqliteMemoryStore` (`SqliteMemoryStoreOptions.tenancy`) and `VertexVectorSearchMemoryStore` on its in-process fake
 * service. Each keeps the mode it was opened with, read once.
 *
 * - `"single-org"` (the default): a record that names no `orgId` belongs to its owner, and an identity that names no
 *   `orgId` is accepted; a record that names an `orgId` is the identity's own only when the identity names the same one.
 * - `"multi-tenant"`: an identity that names an owner, workspace, agent or session but no `orgId` is refused with
 *   `MemoryScopeError` (first named `MemoryDeleteScopeError`), and a record that names no `orgId` is no identity's own.
 * A store reopened in the other mode reads the same records, and its first deletes in the new mode delete nothing silently.
 * In a multi-tenant `SqliteMemoryStore`, a restored `org` record whose `orgId` names no organization is no identity's own.
 * `packages/memory/src/memory-delete-tenancy-mode.test.ts` covers the memory package's stores, the view and the kit.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { createTenantScopedMemoryStore } from "@omega/memory";
import { memorySnapshotBundleFingerprint, type MemoryScopeIdentity, type MemorySnapshotBundle, type MemoryStore, type MemoryTenancy } from "@omega/memory/stores";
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
const base = { tags: ["tenancy"], importance: 0.5 };
const CORPUS: Readonly<Record<string, RecordInput>> = {
  ADA_ACME: { ...base, scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME user note" },
  ADA_GLOBEX: { ...base, scope: "user", ownerId: "ada", orgId: "globex", content: "ADA-GLOBEX user note" },
  ADA_NO_ORG: { ...base, scope: "user", ownerId: "ada", content: "ADA-NO-ORG user note" },
  BOT_NO_ORG: { ...base, scope: "agent", agentId: "bot", content: "BOT-NO-ORG agent lesson" },
  SHARED: { ...base, scope: "global", content: "SHARED handbook" }
};
type Want = "deleted" | "kept" | "refused";
const CASES: ReadonlyArray<readonly [string, MemoryScopeIdentity, keyof typeof CORPUS | "UNKNOWN", Want, Want]> = [
  ["ada, no org", { ownerId: "ada" }, "ADA_NO_ORG", "deleted", "refused"],
  ["ada, no org", { ownerId: "ada" }, "ADA_GLOBEX", "kept", "refused"],
  ["ada, no org", { ownerId: "ada" }, "UNKNOWN", "kept", "refused"],
  ["bot, no org", { agentId: "bot" }, "BOT_NO_ORG", "deleted", "refused"],
  ["ada in acme", { ownerId: "ada", orgId: "acme" }, "ADA_ACME", "deleted", "deleted"],
  ["ada in acme", { ownerId: "ada", orgId: "acme" }, "ADA_GLOBEX", "kept", "kept"],
  ["ada in acme", { ownerId: "ada", orgId: "acme" }, "ADA_NO_ORG", "deleted", "kept"],
  ["ada in acme", { ownerId: "ada", orgId: "acme" }, "SHARED", "kept", "kept"]
];

interface Opener {
  readonly name: string;
  /** Open a fresh store, or with `at`, the store a previous open of this opener holds. */
  open(tenancy: MemoryTenancy | undefined, at?: unknown): Promise<{ readonly store: MemoryStore; readonly at: unknown }>;
}
const OPENERS: readonly Opener[] = [
  {
    name: "SqliteMemoryStore",
    open: async (tenancy, at) => {
      let file = at as string | undefined;
      if (file === undefined) {
        const dir = mkdtempSync(join(tmpdir(), "omega-core-tenancy-mode-"));
        dirs.push(dir);
        file = join(dir, "memory.db");
      }
      return { store: await SqliteMemoryStore.open(file, tenancy === undefined ? {} : { tenancy }), at: file };
    }
  },
  {
    name: "VertexVectorSearchMemoryStore (fake service)",
    open: async (tenancy, at) => {
      const fake = (at as ReturnType<typeof createVertexVectorSearchFakeService> | undefined) ?? createVertexVectorSearchFakeService();
      const store = await VertexVectorSearchMemoryStore.open({
        indexName: fake.indexName,
        endpointName: fake.endpointName,
        deployedIndexId: fake.deployedIndexId,
        queryBaseUrl: fake.queryBaseUrl,
        vectorDimensions: fake.dimensions,
        transport: fake.transport,
        embedder: null,
        ...(tenancy === undefined ? {} : { tenancy })
      });
      return { store, at: fake };
    }
  }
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

async function seed(store: MemoryStore): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  const written = await putAllAsAdministrator(store, Object.values(CORPUS));
  Object.keys(CORPUS).forEach((key, index) => (ids[key] = written[index]!.id));
  return ids;
}
// The administrator's read, in either mode: a multi-tenant store refuses a list with no identity (ruling on calls with no identity).
const contents = async (store: MemoryStore): Promise<string[]> => (await store.list(undefined, { allTenants: true })).map((record) => record.content).sort();
async function outcome(call: () => Promise<boolean>): Promise<Want | "other"> {
  try {
    return (await call()) ? "deleted" : "kept";
  } catch (error) {
    return (error as { code?: unknown } | null)?.code === "MEMORY_SCOPE" ? "refused" : "other";
  }
}
const tenancyOf = (store: MemoryStore): unknown => (store as unknown as { tenancy?: unknown }).tenancy;

describe.each(OPENERS)("the tenancy mode on $name", (opener) => {
  it("keeps the mode it was opened with, single-org when left out, and refuses any other value", async () => {
    expect(tenancyOf((await opener.open(undefined)).store)).toBe("single-org");
    expect(tenancyOf((await opener.open("single-org")).store)).toBe("single-org");
    expect(tenancyOf((await opener.open("multi-tenant")).store)).toBe("multi-tenant");
    await expect(opener.open("multi_tenant" as MemoryTenancy)).rejects.toThrow(TypeError);
  });

  it.each(["single-org", "multi-tenant"] as const)("%s: each case deletes, keeps or refuses as the mode says, and nothing else moves", async (tenancy) => {
    for (const [label, identity, target, single, multi] of CASES) {
      const { store } = await opener.open(tenancy);
      const ids = await seed(store);
      const before = await contents(store);
      const want = tenancy === "single-org" ? single : multi;
      const id = target === "UNKNOWN" ? "mem_does_not_exist" : ids[target]!;
      expect(await outcome(() => store.delete(id, { identity })), `${label} -> ${target}`).toBe(want);
      const gone = want === "deleted" ? [CORPUS[target]!.content] : [];
      expect(await contents(store), `${label} -> ${target}`).toEqual(before.filter((content) => !gone.includes(content)));
    }
  });

  it("reopened from single-org as multi-tenant: the same records, those that name no org become the administrator's, and nothing is deleted silently", async () => {
    const first = await opener.open("single-org");
    const ids = await seed(first.store);
    expect(await first.store.delete(ids["BOT_NO_ORG"]!, { identity: { agentId: "bot" } })).toBe(true);
    const before = await contents(first.store);
    (first.store as unknown as { close?: () => void }).close?.();

    const { store } = await opener.open("multi-tenant", first.at);
    expect(tenancyOf(store)).toBe("multi-tenant");
    expect(await contents(store)).toEqual(before);
    for (const id of [ids["ADA_NO_ORG"]!, ids["ADA_ACME"]!, "mem_does_not_exist"]) {
      await expect(store.delete(id, { identity: { ownerId: "ada" } })).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
    }
    expect(await store.delete(ids["ADA_NO_ORG"]!, { identity: { ownerId: "ada", orgId: "acme" } })).toBe(false);
    expect(await contents(store)).toEqual(before);
    // The administrator says so in multi-tenant (ruling on calls with no identity): allTenants: true with an actor, which
    // SQLite's operation log records and Vertex, with none, refuses.
    await expect(store.delete(ids["ADA_NO_ORG"]!)).rejects.toMatchObject({ code: "MEMORY_IDENTITY_REQUIRED" });
    const administrator = store.delete(ids["ADA_NO_ORG"]!, { allTenants: true, actor: { userId: "dpo@platform" } });
    if (opener.name === "SqliteMemoryStore") expect(await administrator).toBe(true);
    else await expect(administrator).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
    const gone = opener.name === "SqliteMemoryStore" ? ["ADA-NO-ORG user note"] : [];
    expect(await contents(store)).toEqual(before.filter((content) => !gone.includes(content)));
  });
});

/**
 * `put` refuses an `org` record whose `orgId` is `""` or not a string, but `restoreSnapshot` takes
 * one (now only as an administrator's audited re-home, and never one whose `orgId` is not a string). Such a record names no organization, so in a multi-tenant store `{ orgId: 5 }` keeps it, on the store and through
 * the tenant view, and `{ orgId: "" }`, which names no id, is refused there; they used
 * to delete it with an ordinary `record.delete` entry.
 */
describe("multi-tenant SqliteMemoryStore: an org record naming no organization", () => {
  it.each(["", 5] as const)("a restored org record whose orgId is %j is no identity's own, an identity naming the same orgId included", async (orgId) => {
    const { store: opened } = await OPENERS[0]!.open("multi-tenant");
    const store = opened as SqliteMemoryStore;
    const odd = { ...base, scope: "org" as const, orgId: orgId as unknown as string, content: "ORG-NONE org note" };
    // A multi-tenant store refuses it before the binding check: it names no organization (MemoryScopeError).
    await expect(store.put(odd), "put refuses it").rejects.toMatchObject({ code: "MEMORY_SCOPE", operation: "put" });
    await store.put({ ...odd, orgId: "acme" });
    const exported = JSON.parse(JSON.stringify(await store.exportSnapshot())) as MemorySnapshotBundle;
    const records = exported.records.map((record) => ({ ...record, orgId }) as unknown as MemoryRecord);
    const bundle = { ...exported, records, fingerprint: memorySnapshotBundleFingerprint({ ...exported, records }) };
    const identity = { orgId } as unknown as MemoryScopeIdentity;
    if (typeof orgId !== "string") {
      // restoreSnapshot refuses a record whose orgId is not a string, so this store never holds one.
      await expect(store.restoreSnapshot(bundle, { allowOrgRehome: true, actor: { userId: "dpo@platform" } }), "restoreSnapshot refuses it").rejects.toThrow(TypeError);
      const [kept] = await store.list(undefined, { allTenants: true });
      expect(kept?.orgId, "nothing was restored").toBe("acme");
      expect(await store.delete(kept!.id, { identity }), "the store").toBe(false);
      expect(await store.list(undefined, { allTenants: true }), "nothing moved").toHaveLength(1);
      store.close();
      return;
    }
    // Moving the store's acme record to orgId "" is an administrator's re-home, with an actor on the log.
    await store.restoreSnapshot(bundle, { allowOrgRehome: true, actor: { userId: "dpo@platform" } });
    const [record] = await store.list(undefined, { allTenants: true });
    expect(record?.orgId, "restoreSnapshot took it").toBe(orgId);
    const id = record!.id;
    if (orgId === "") {
      const refused = { code: "MEMORY_IDENTITY_REQUIRED", operation: "delete" };
      await expect(store.delete(id, { identity }), "the store").rejects.toMatchObject(refused);
      await expect(createTenantScopedMemoryStore(store, identity).delete(id), "the view").rejects.toMatchObject(refused);
    } else {
      expect(await store.delete(id, { identity }), "the store").toBe(false);
      expect(await createTenantScopedMemoryStore(store, identity).delete(id), "the view").toBe(false);
    }
    expect(await store.delete(id, { identity: { orgId: "acme" } }), "another org").toBe(false);
    expect(await store.list(undefined, { allTenants: true }), "nothing moved").toHaveLength(1);
    await expect(store.delete(id), "no identity").rejects.toMatchObject({ code: "MEMORY_IDENTITY_REQUIRED" });
    expect(await store.delete(id, { allTenants: true, actor: { userId: "dpo@platform" } }), "the administrator's call").toBe(true);
    store.close();
  });
});
