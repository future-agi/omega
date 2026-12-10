/**
 * The tenant attack on `list()` and `delete(id)` (C:M2) for the two record stores that live in core:
 * `SqliteMemoryStore`, on a real SQLite file, and `VertexVectorSearchMemoryStore`, on the in-process fake
 * of the Vertex AI Vector Search service. Tenant B, acting with its own identity, lists the store and
 * deletes every id tenant A owns: it sees nothing of A's, removes nothing, and an id it may not see gets the
 * answer an unknown id gets. Variants of A's ids are other tenants, and an identity key that is present but
 * empty sees only `global` records. The positive twins: A deletes its own record, and a call without an
 * identity is still the administrator's. `packages/memory/src/memory-list-delete-tenancy.test.ts` runs the
 * same attack over the memory package's own stores.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { createTenantScopedMemoryStore } from "@omega/memory";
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

const ACME = { orgId: "acmé", workspaceId: "acmé-ws", agentId: "acmé-agent", ownerId: "acmé-owner", sessionId: "acmé-session" } as const;
const GLOBEX = { orgId: "globex", workspaceId: "globex-ws", agentId: "globex-agent", ownerId: "globex-owner", sessionId: "globex-session" } as const;

function tenantInputs(id: typeof ACME | typeof GLOBEX, secret: string): RecordInput[] {
  const base = { tags: ["tenancy"], importance: 0.5 };
  return [
    { ...base, scope: "org", orgId: id.orgId, content: `${secret} org note` },
    { ...base, scope: "workspace", orgId: id.orgId, workspaceId: id.workspaceId, content: `${secret} workspace note` },
    { ...base, scope: "agent", orgId: id.orgId, workspaceId: id.workspaceId, agentId: id.agentId, content: `${secret} agent note` },
    { ...base, scope: "user", orgId: id.orgId, workspaceId: id.workspaceId, ownerId: id.ownerId, content: `${secret} user note` },
    { ...base, scope: "session", orgId: id.orgId, sessionId: id.sessionId, ownerId: id.ownerId, content: `${secret} session note` }
  ];
}

const CORPUS: readonly RecordInput[] = [
  ...tenantInputs(ACME, "ACMESECRET"),
  ...tenantInputs(GLOBEX, "GLOBEXSECRET"),
  { scope: "global", content: "SHARED handbook", tags: [], importance: 0.5 }
];

const VARIANTS: ReadonlyArray<readonly [string, (value: string) => string]> = [
  ["upper case", (value) => value.toUpperCase()],
  ["trailing space", (value) => `${value} `],
  ["decomposed é (NFD)", (value) => value.normalize("NFD")],
  ["zero-width space", (value) => `${value.slice(0, 2)}​${value.slice(2)}`],
  ["percent-encoded UTF-8", (value) => encodeURIComponent(value)]
];

const as = (identity: MemoryScopeIdentity): MemoryDeleteOptions => ({ identity });
const contents = (records: readonly MemoryRecord[]): string[] => records.map((record) => record.content).sort();
const acmeOf = (records: readonly MemoryRecord[]): MemoryRecord[] => records.filter((record) => record.content.startsWith("ACMESECRET"));

async function seeded(store: MemoryStore): Promise<MemoryStore> {
  for (const input of CORPUS) await store.put(input);
  return store;
}

const factories: ReadonlyArray<{ readonly name: string; create(): Promise<MemoryStore> }> = [
  {
    name: "SqliteMemoryStore",
    create: async () => {
      const dir = mkdtempSync(join(tmpdir(), "omega-core-list-delete-"));
      dirs.push(dir);
      return seeded(await SqliteMemoryStore.open(join(dir, "memory.db")));
    }
  },
  {
    name: "VertexVectorSearchMemoryStore (fake service)",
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
          embedder: null
        })
      );
    }
  }
];

async function deleteEntries(store: MemoryStore): Promise<number | undefined> {
  // An operation names what it did in `kind` (it has no `type`), so counting `type` would always count 0.
  const log = store as MemoryStore & { listOperations?: () => Promise<readonly { kind: string }[]> };
  return log.listOperations === undefined ? undefined : (await log.listOperations()).filter((entry) => entry.kind === "record.delete").length;
}

describe.each(factories)("list() and delete(id) as a tenant: $name", (factory) => {
  it("tenant B lists none of A's records, and its own are all there", async () => {
    const store = await factory.create();
    const seen = await store.list(undefined, as(GLOBEX));
    expect(acmeOf(seen)).toEqual([]);
    expect(contents(seen)).toEqual([...tenantInputs(GLOBEX, "GLOBEXSECRET").map((input) => input.content), "SHARED handbook"].sort());
    for (const scope of ["org", "workspace", "agent", "user", "session", "global"] as const) {
      expect(acmeOf(await store.list(scope, as(GLOBEX))), scope).toEqual([]);
    }
  });

  it("tenant B holding every one of A's ids deletes nothing, and gets the answer an unknown id gets", async () => {
    const store = await factory.create();
    const acme = acmeOf(await store.list());
    expect(acme).toHaveLength(5);
    const logged = await deleteEntries(store);
    for (const record of acme) {
      expect(await store.delete(record.id, { ...as(GLOBEX), redactContent: true }), record.content).toBe(false);
    }
    expect(await store.delete("mem_guessed_id_that_does_not_exist", as(GLOBEX))).toBe(false);
    expect(contents(acmeOf(await store.list()))).toEqual(contents(acme));
    expect(await deleteEntries(store)).toBe(logged);
  });

  it.each(VARIANTS)("a variant of A's ids (%s) lists and deletes nothing of A's", async (_label, variant) => {
    const store = await factory.create();
    const identity = Object.fromEntries(Object.entries(ACME).map(([key, value]) => [key, variant(value)])) as MemoryScopeIdentity;
    expect(acmeOf(await store.list(undefined, as(identity)))).toEqual([]);
    for (const record of acmeOf(await store.list())) {
      expect(await store.delete(record.id, as(identity)), record.content).toBe(false);
    }
    expect(acmeOf(await store.list())).toHaveLength(5);
    expect(acmeOf(await store.list(undefined, as(ACME)))).toHaveLength(5);
  });

  it("an identity key that is present but empty sees only global records and deletes no tenant record", async () => {
    const store = await factory.create();
    for (const options of [{ identity: undefined }, { identity: {} }, { identity: null } as unknown as MemoryDeleteOptions]) {
      expect(contents(await store.list(undefined, options))).toEqual(["SHARED handbook"]);
      for (const record of acmeOf(await store.list())) {
        expect(await store.delete(record.id, options), record.content).toBe(false);
      }
    }
    expect(acmeOf(await store.list())).toHaveLength(5);
  });

  it("tenant A deletes its own record, and a call without an identity is the administrator's (the positive twins)", async () => {
    const store = await factory.create();
    const own = acmeOf(await store.list(undefined, as(ACME))).find((record) => record.scope === "user")!;
    expect(await store.delete(own.id, as(ACME))).toBe(true);
    expect((await store.list()).some((record) => record.id === own.id)).toBe(false);
    expect(await store.list()).toHaveLength(CORPUS.length - 1);
    const other = acmeOf(await store.list())[0]!;
    expect(await store.delete(other.id)).toBe(true);
    expect(await store.list()).toHaveLength(CORPUS.length - 2);
  });
});

/*
 * Delete authority (S4). Seeing a shared record is not owning it: a `global` record has no tenant, and an
 * owner-less `session` record is seen by whoever names the session. With an identity, `delete(id)` removes
 * only the caller's own records; a shared one goes only through the administrator's call, without an
 * identity. What a tenant can see does not change: search and list return the shared records as before.
 */
const ACME_GLOBAL = "ACMESECRET global note that names its owner";
const GLOBEX_GLOBAL = "GLOBEXSECRET global note that names its owner";
const SESSION_SHARED = "SESSIONSHARED a note the whole session sees, written without an owner";
const SHARING_CORPUS: readonly RecordInput[] = [
  ...CORPUS,
  { scope: "global", ownerId: ACME.ownerId, content: ACME_GLOBAL, tags: [], importance: 0.5 },
  { scope: "global", ownerId: GLOBEX.ownerId, content: GLOBEX_GLOBAL, tags: [], importance: 0.5 },
  { scope: "session", orgId: GLOBEX.orgId, sessionId: GLOBEX.sessionId, content: SESSION_SHARED, tags: [], importance: 0.5 }
];
const GLOBEX_NO_OWNER: MemoryScopeIdentity = { orgId: GLOBEX.orgId, workspaceId: GLOBEX.workspaceId, agentId: GLOBEX.agentId, sessionId: GLOBEX.sessionId };
const SHARED_QUERY = "global note names owner handbook session sees written";
const isShared = (record: MemoryRecord): boolean => record.scope === "global" || record.content === SESSION_SHARED;

async function sharing(factory: (typeof factories)[number]): Promise<MemoryStore> {
  const store = await factory.create();
  for (const input of SHARING_CORPUS.slice(CORPUS.length)) await store.put(input);
  return store;
}

describe.each(factories)("delete authority: an identity deletes only its own tenant's records: $name", (factory) => {
  it("tenant B sees the global records, through search and list, and deleting one returns false and keeps it", async () => {
    const store = await sharing(factory);
    const globals = (await store.list()).filter((record) => record.scope === "global");
    expect(contents(globals)).toEqual([ACME_GLOBAL, GLOBEX_GLOBAL, "SHARED handbook"].sort());
    const seen = await store.list("global", as(GLOBEX));
    expect(contents(seen)).toEqual([GLOBEX_GLOBAL, "SHARED handbook"].sort());
    const found = await store.search({ text: SHARED_QUERY, scopes: ["global"], ...GLOBEX, limit: 50 });
    expect(contents(found.map((result) => result.record))).toEqual(contents(seen));
    const logged = await deleteEntries(store);
    for (const record of seen) {
      expect(await store.delete(record.id, { ...as(GLOBEX), redactContent: true }), record.content).toBe(false);
      expect(await store.delete(record.id, as(ACME)), `ACME: ${record.content}`).toBe(false);
    }
    expect(contents((await store.list()).filter((record) => record.scope === "global"))).toEqual(contents(globals));
    expect(await deleteEntries(store)).toBe(logged);
  });

  it("another tenant's global note and the session's owner-less note, both in B's view, are not B's to delete", async () => {
    const store = await sharing(factory);
    const seen = await store.list(undefined, as(GLOBEX_NO_OWNER));
    const shared = seen.filter(isShared);
    expect(contents(shared)).toEqual([ACME_GLOBAL, GLOBEX_GLOBAL, "SHARED handbook", SESSION_SHARED].sort());
    const found = await store.search({ text: SHARED_QUERY, scopes: ["global", "session"], ...GLOBEX_NO_OWNER, limit: 50 });
    expect(contents(found.map((result) => result.record))).toEqual(contents(shared));
    for (const record of shared) {
      expect(await store.delete(record.id, as(GLOBEX_NO_OWNER)), record.content).toBe(false);
    }
    expect(contents((await store.list()).filter(isShared))).toEqual(contents(shared));
    const own = seen.filter((record) => !isShared(record));
    expect(own.map((record) => record.scope).sort()).toEqual(["agent", "org", "workspace"]);
    for (const record of own) {
      expect(await store.delete(record.id, as(GLOBEX_NO_OWNER)), record.content).toBe(true);
    }
  });

  it("the id that binds a record is not enough: B's ids under another organization or workspace delete none of the records they cannot see", async () => {
    const store = await sharing(factory);
    const bound = (await store.list()).filter((record) => record.content.startsWith("GLOBEXSECRET") && record.scope !== "global");
    expect(bound).toHaveLength(5);
    for (const identity of [{ ...GLOBEX, orgId: "initech" }, { ...GLOBEX, workspaceId: "initech-ws" }]) {
      const seen = new Set((await store.list(undefined, as(identity))).map((record) => record.id));
      for (const record of bound.filter((candidate) => !seen.has(candidate.id))) {
        expect(await store.delete(record.id, as(identity)), `${JSON.stringify(identity)}: ${record.content}`).toBe(false);
      }
    }
    expect((await store.list()).filter((record) => record.content.startsWith("GLOBEXSECRET") && record.scope !== "global")).toHaveLength(5);
  });

  it("an identity key that is present but empty deletes no record at all, the global ones included", async () => {
    const store = await sharing(factory);
    const globals = (await store.list()).filter((record) => record.scope === "global");
    for (const options of [{ identity: undefined }, { identity: {} }, { identity: null } as unknown as MemoryDeleteOptions]) {
      expect(contents(await store.list(undefined, options))).toEqual(contents(globals));
      for (const record of globals) {
        expect(await store.delete(record.id, options), record.content).toBe(false);
      }
    }
    expect((await store.list()).filter((record) => record.scope === "global")).toHaveLength(3);
  });

  it.each(VARIANTS)("a variant (%s) of a tenant's ids, or of a shared record's id, deletes nothing", async (_label, variant) => {
    const store = await sharing(factory);
    const shared = (await store.list()).find((record) => record.content === "SHARED handbook")!;
    const varied = Object.fromEntries(Object.entries(ACME).map(([key, value]) => [key, variant(value)])) as MemoryScopeIdentity;
    expect(contents(await store.list("global", as(varied)))).toEqual(["SHARED handbook"]);
    expect(await store.delete(shared.id, as(varied))).toBe(false);
    expect(await store.delete(variant(shared.id), as(ACME))).toBe(false);
    expect((await store.list()).some((record) => record.id === shared.id)).toBe(true);
  });

  it("B deletes its own records in every tenant-bound scope, and the administrator deletes every shared one (the positive twins)", async () => {
    const store = await sharing(factory);
    const own = (await store.list(undefined, as(GLOBEX))).filter((record) => record.content.startsWith("GLOBEXSECRET") && record.scope !== "global");
    expect(own.map((record) => record.scope).sort()).toEqual(["agent", "org", "session", "user", "workspace"]);
    const logged = await deleteEntries(store);
    for (const record of own) {
      expect(await store.delete(record.id, as(GLOBEX)), record.content).toBe(true);
    }
    const shared = (await store.list()).filter(isShared);
    expect(shared).toHaveLength(4);
    for (const record of shared) {
      expect(await store.delete(record.id), record.content).toBe(true);
    }
    const left = await store.list();
    expect(left.filter(isShared)).toEqual([]);
    expect(left.filter((record) => record.content.startsWith("GLOBEXSECRET"))).toEqual([]);
    expect(acmeOf(left)).toHaveLength(5);
    // The count is live on the store that keeps an operation log: each admitted delete is one entry.
    expect(await deleteEntries(store)).toBe(logged === undefined ? undefined : logged + 9);
  });
});

/*
 * An owner given as `null` is no owner (S4, B1). Reads treat a `session` record's `null` owner as none, so the
 * record is shared by whoever names the session; a caller that also names a `null` owner does not own it.
 */
describe.each(factories)("delete authority: an owner given as null is no owner: $name", (factory) => {
  it("a caller naming a null owner sees the session note stored with a null owner and cannot delete it; the administrator can", async () => {
    const store = await factory.create();
    const note = await store.put({
      scope: "session",
      orgId: GLOBEX.orgId,
      sessionId: GLOBEX.sessionId,
      ownerId: null as unknown as string,
      content: "SESSIONNULLOWNER a note whose owner was written as null",
      tags: [],
      importance: 0.5
    });
    expect((await store.list()).find((record) => record.id === note.id)?.ownerId).toBeNull();
    const callers = [
      { orgId: GLOBEX.orgId, sessionId: GLOBEX.sessionId, ownerId: null },
      { ...GLOBEX_NO_OWNER, ownerId: null },
      { orgId: GLOBEX.orgId, sessionId: GLOBEX.sessionId }
    ] as unknown as readonly MemoryScopeIdentity[];
    const logged = await deleteEntries(store);
    for (const identity of callers) {
      expect((await store.list("session", as(identity))).some((record) => record.id === note.id), JSON.stringify(identity)).toBe(true);
      expect(await store.delete(note.id, as(identity)), JSON.stringify(identity)).toBe(false);
      expect(await store.delete(note.id, { ...as(identity), redactContent: true }), JSON.stringify(identity)).toBe(false);
    }
    // Without the organization: the store, single-org by default, takes the caller and the note is still not its own;
    // a multi-tenant view refuses the delete before the owner is looked at (S4b).
    for (const identity of [{ sessionId: GLOBEX.sessionId, ownerId: null }, { sessionId: GLOBEX.sessionId }] as unknown as readonly MemoryScopeIdentity[]) {
      expect(await store.delete(note.id, as(identity)), JSON.stringify(identity)).toBe(false);
      const multiTenant = createTenantScopedMemoryStore(store, identity, { tenancy: "multi-tenant" });
      await expect(multiTenant.delete(note.id), JSON.stringify(identity)).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
    }
    expect((await store.list()).some((record) => record.id === note.id)).toBe(true);
    expect(await deleteEntries(store)).toBe(logged);
    expect(await store.delete(note.id)).toBe(true);
    expect(await deleteEntries(store)).toBe(logged === undefined ? undefined : logged + 1);
  });
});
