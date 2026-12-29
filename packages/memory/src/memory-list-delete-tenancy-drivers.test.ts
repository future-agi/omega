/**
 * The tenant gate on `list()` and `delete(id)` for the backend drivers this suite cannot run end to end:
 * their services need a daemon (`*.docker.test.ts` covers them when one answers), or an optional
 * dependency that is not installed (`*.optdep.test.ts`). `memory-list-delete-tenancy.test.ts` attacks
 * every store that can be built here; this file covers the rest at the one boundary that needs no service.
 *
 * Each driver runs as a bare instance (`Object.create(Driver.prototype)`): its `loadAll()` returns the
 * test's records, and it has no client, connection or state at all, so any other access to its service
 * throws. That makes three things observable:
 *  - `list(scope, { identity })` returns exactly what that identity may see, through the driver's own list;
 *  - a refused `delete(id, { identity })` resolves `false` having read nothing but `loadAll()`: had it gone
 *    on to the service, it would have thrown;
 *  - an admitted delete, and a delete without an identity, go on into the driver's own delete body, which
 *    then throws for want of a client: the gate lets them through.
 * This proves that the gate runs, and runs first. It does not prove a driver against its real service.
 */
import { describe, expect, it, vi } from "vitest";

import {
  CassandraMemoryStore,
  ChromaMemoryStore,
  ElasticMemoryStore,
  FaissMemoryStore,
  FalkorDbMemoryStore,
  KuzuLocalMemoryStore,
  KuzuMemoryStore,
  LanceDbMemoryStore,
  HydraDbMemoryStore,
  MemgraphMemoryStore,
  MilvusMemoryStore,
  MongoDbMemoryStore,
  MySqlMemoryStore,
  Neo4jMemoryStore,
  OpenSearchMemoryStore,
  PgVectorMemoryStore,
  QdrantMemoryStore,
  RedisMemoryStore,
  WeaviateMemoryStore,
  createMemoryRecord,
  type MemoryRecord,
  type MemoryScopeIdentity,
  type MemoryStore,
  type MemoryTenancy
} from "./index.js";

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;

const ACME: MemoryScopeIdentity = { orgId: "acme", workspaceId: "acme-ws", ownerId: "acme-owner" };
const GLOBEX: MemoryScopeIdentity = { orgId: "globex", workspaceId: "globex-ws", ownerId: "globex-owner" };

function tenantInputs(identity: MemoryScopeIdentity, secret: string): RecordInput[] {
  const base = { tags: [], importance: 0.5 };
  return [
    { ...base, scope: "org", orgId: identity.orgId!, content: `${secret} org note` },
    { ...base, scope: "workspace", orgId: identity.orgId!, workspaceId: identity.workspaceId!, content: `${secret} workspace note` },
    { ...base, scope: "user", orgId: identity.orgId!, workspaceId: identity.workspaceId!, ownerId: identity.ownerId!, content: `${secret} user note` }
  ];
}

const RECORDS: readonly MemoryRecord[] = [
  ...tenantInputs(ACME, "ACMESECRET"),
  ...tenantInputs(GLOBEX, "GLOBEXSECRET"),
  { scope: "global" as const, content: "SHARED handbook", tags: [], importance: 0.5 }
].map((input) => createMemoryRecord(input));

const ACME_RECORDS = RECORDS.filter((record) => record.content.startsWith("ACMESECRET"));
const contents = (records: readonly MemoryRecord[]): string[] => records.map((record) => record.content).sort();

/** A driver class. Only its prototype is used: `bare` builds an instance without running the constructor. */
type Driver = { readonly prototype: MemoryStore };

/**
 * A driver instance with no service behind it: only `loadAll()` answers, from `records` (`RECORDS` by default). Its
 * `tenancy` is what its constructor would keep from the options: left out, the gate takes `"single-org"`.
 */
function bare(
  driver: Driver,
  records: readonly MemoryRecord[] = RECORDS,
  tenancy?: MemoryTenancy
): { readonly store: MemoryStore; readonly loads: { count: number } } {
  const loads = { count: 0 };
  const store = Object.create(driver.prototype) as MemoryStore & Record<string, unknown>;
  if (tenancy !== undefined) store["tenancy"] = tenancy;
  store["loadAll"] = async () => {
    loads.count += 1;
    return records.map((record) => ({ ...record }));
  };
  // LanceDB queues every delete behind its previous write; the queue is the only state its delete needs first.
  store["tail"] = Promise.resolve();
  if (driver === PgVectorMemoryStore) {
    // pgvector filters its list by scope in SQL. The bare client answers that one query and throws on any other.
    store["client"] = {
      query: async (sql: string, payload: unknown) => {
        if (!sql.includes("json_agg(record ORDER BY seq)")) {
          throw new Error(`service reached: ${sql.slice(0, 40)}`);
        }
        const scope = Array.isArray(payload) ? payload[0] : undefined;
        return records.filter((record) => scope === undefined || record.scope === scope).map((record) => ({ ...record }));
      }
    };
  }
  return { store, loads };
}

const DRIVERS: ReadonlyArray<{ readonly name: string; readonly driver: Driver }> = [
  { name: "cassandra", driver: CassandraMemoryStore },
  { name: "chroma", driver: ChromaMemoryStore },
  { name: "elasticsearch", driver: ElasticMemoryStore },
  { name: "faiss", driver: FaissMemoryStore },
  { name: "falkordb", driver: FalkorDbMemoryStore },
  { name: "kuzu (server)", driver: KuzuMemoryStore },
  { name: "kuzu (embedded)", driver: KuzuLocalMemoryStore },
  { name: "lancedb", driver: LanceDbMemoryStore },
  { name: "hydradb", driver: HydraDbMemoryStore },
  { name: "memgraph", driver: MemgraphMemoryStore },
  { name: "milvus", driver: MilvusMemoryStore },
  { name: "mongodb", driver: MongoDbMemoryStore },
  { name: "mysql", driver: MySqlMemoryStore },
  { name: "neo4j", driver: Neo4jMemoryStore },
  { name: "pgvector (and supabase, which opens it)", driver: PgVectorMemoryStore },
  { name: "qdrant", driver: QdrantMemoryStore },
  { name: "redis (and valkey)", driver: RedisMemoryStore },
  { name: "weaviate", driver: WeaviateMemoryStore }
];

describe.each(DRIVERS)("$name: the list and delete tenant gate runs, and runs first", ({ driver }) => {
  it("list as a tenant returns only what that tenant may see; without an identity it returns every record", async () => {
    const { store } = bare(driver);
    expect(contents(await store.list(undefined, { identity: GLOBEX }))).toEqual(
      ["GLOBEXSECRET org note", "GLOBEXSECRET workspace note", "GLOBEXSECRET user note", "SHARED handbook"].sort()
    );
    expect(contents(await store.list("workspace", { identity: GLOBEX }))).toEqual(["GLOBEXSECRET workspace note"]);
    // A's exact workspace and owner ids under an organization id that differs only in case: the organization
    // boundary shuts out every one of A's records.
    expect(contents(await store.list(undefined, { identity: { ...ACME, orgId: "ACME" } }))).toEqual(["SHARED handbook"]);
    expect(contents(await store.list(undefined, { identity: ACME })).filter((text) => text.startsWith("ACME"))).toHaveLength(3);
    expect(await store.list(undefined, { identity: undefined })).toEqual(RECORDS.filter((record) => record.scope === "global"));
    expect(await store.list()).toHaveLength(RECORDS.length);
  });

  it("a delete the identity may not see resolves false having read nothing but loadAll()", async () => {
    const { store, loads } = bare(driver);
    for (const record of ACME_RECORDS) {
      await expect(store.delete(record.id, { identity: GLOBEX }), record.content).resolves.toBe(false);
      await expect(store.delete(record.id, { identity: undefined }), record.content).resolves.toBe(false);
    }
    await expect(store.delete("mem_unknown_id", { identity: GLOBEX })).resolves.toBe(false);
    expect(loads.count).toBe(ACME_RECORDS.length * 2 + 1);
  });

  it("an admitted delete, and a delete without an identity, go on into the driver's own delete", async () => {
    const { store } = bare(driver);
    const own = ACME_RECORDS[0]!;
    await expect(store.delete(own.id, { identity: ACME })).rejects.toThrow();
    await expect(store.delete(own.id)).rejects.toThrow();
  });
});

/*
 * Delete authority (S4): seeing a shared record is not owning it. A `global` record has no tenant, and an
 * owner-less `session` record is seen by whoever names the session, so with an identity no caller may delete
 * either: the refusal resolves `false` having read nothing but `loadAll()`. The caller's own record in the
 * same view, and the administrator's delete of a shared record, go on into the driver.
 */
const GLOBEX_SESSION: MemoryScopeIdentity = { ...GLOBEX, sessionId: "globex-session" };
const GLOBEX_NO_OWNER: MemoryScopeIdentity = { orgId: "globex", workspaceId: "globex-ws", sessionId: "globex-session" };
const SHARING_INPUTS: readonly RecordInput[] = [
  { scope: "global", ownerId: "globex-owner", content: "GLOBEXSECRET global note that names its owner", tags: [], importance: 0.5 },
  { scope: "global", ownerId: "acme-owner", content: "ACMESECRET global note that names its owner", tags: [], importance: 0.5 },
  { scope: "session", sessionId: "globex-session", content: "SESSIONSHARED note written without an owner", tags: [], importance: 0.5 },
  // The note names its organization: a record that names none is no caller's own (S4b).
  { scope: "session", orgId: "globex", sessionId: "globex-session", ownerId: "globex-owner", content: "GLOBEXSECRET session note", tags: [], importance: 0.5 }
];
const SHARING: readonly MemoryRecord[] = [...RECORDS, ...SHARING_INPUTS.map((input) => createMemoryRecord(input))];
const SHARED_RECORDS = SHARING.filter(
  (record) => record.scope === "global" || (record.scope === "session" && record.ownerId === undefined)
);

describe.each(DRIVERS)("$name: a shared record the caller sees is refused before any I/O", ({ driver }) => {
  it("each caller lists the shared records it may see, and deleting any of them resolves false having read only loadAll()", async () => {
    const { store, loads } = bare(driver, SHARING);
    const shared = (records: readonly MemoryRecord[]) =>
      contents(records.filter((record) => SHARED_RECORDS.some((candidate) => candidate.id === record.id)));
    expect(shared(await store.list(undefined, { identity: GLOBEX_SESSION }))).toEqual(
      ["GLOBEXSECRET global note that names its owner", "SHARED handbook"].sort()
    );
    expect(shared(await store.list(undefined, { identity: GLOBEX_NO_OWNER }))).toEqual(
      ["ACMESECRET global note that names its owner", "GLOBEXSECRET global note that names its owner", "SESSIONSHARED note written without an owner", "SHARED handbook"].sort()
    );
    expect(shared(await store.list(undefined, { identity: {} }))).toEqual(
      ["ACMESECRET global note that names its owner", "GLOBEXSECRET global note that names its owner", "SHARED handbook"].sort()
    );
    const callers: readonly MemoryScopeIdentity[] = [GLOBEX_SESSION, GLOBEX_NO_OWNER, ACME, {}];
    const loadsBefore = loads.count;
    for (const record of SHARED_RECORDS) {
      for (const identity of callers) {
        await expect(store.delete(record.id, { identity }), `${JSON.stringify(identity)}: ${record.content}`).resolves.toBe(false);
      }
      await expect(store.delete(record.id, { identity: GLOBEX_SESSION, redactContent: true }), record.content).resolves.toBe(false);
    }
    expect(SHARED_RECORDS).toHaveLength(4);
    expect(loads.count - loadsBefore).toBe(SHARED_RECORDS.length * (callers.length + 1));
  });

  it("the caller's own session record goes on into the driver, and so does the administrator's delete of a shared record", async () => {
    const { store } = bare(driver, SHARING);
    const ownSession = SHARING.find((record) => record.content === "GLOBEXSECRET session note")!;
    await expect(store.delete(ownSession.id, { identity: GLOBEX_SESSION })).rejects.toThrow();
    for (const record of SHARED_RECORDS) {
      await expect(store.delete(record.id), record.content).rejects.toThrow();
    }
  });

  it("an owner given as null is no owner: a caller naming a null owner is refused a session note stored with a null owner, having read only loadAll()", async () => {
    // Reads treat the null owner as none, so the note is shared by whoever names the session; null on both sides
    // is not a present, equal owner.
    const nullOwner = { ...createMemoryRecord({ scope: "session", sessionId: "globex-session", content: "SESSIONNULLOWNER note", tags: [], importance: 0.5 }), ownerId: null as unknown as string };
    const { store, loads } = bare(driver, [...SHARING, nullOwner]);
    const callers = [
      { orgId: "globex", sessionId: "globex-session", ownerId: null },
      { ...GLOBEX_NO_OWNER, ownerId: null },
      { orgId: "globex", sessionId: "globex-session" }
    ] as unknown as readonly MemoryScopeIdentity[];
    // Callers that name no organization: a single-org store (the default) takes them, a multi-tenant one refuses them (S4b).
    const withoutOrg = [{ sessionId: "globex-session", ownerId: null }, { sessionId: "globex-session" }] as unknown as readonly MemoryScopeIdentity[];
    for (const identity of [...callers, ...withoutOrg]) {
      expect((await store.list("session", { identity })).some((record) => record.id === nullOwner.id), JSON.stringify(identity)).toBe(true);
    }
    const loadsBefore = loads.count;
    for (const identity of callers) {
      await expect(store.delete(nullOwner.id, { identity }), JSON.stringify(identity)).resolves.toBe(false);
    }
    expect(loads.count - loadsBefore).toBe(callers.length);
    // Single-org: no organization is needed, and the note is still no caller's own.
    for (const identity of withoutOrg) {
      await expect(store.delete(nullOwner.id, { identity }), JSON.stringify(identity)).resolves.toBe(false);
    }
    expect(loads.count - loadsBefore).toBe(callers.length + withoutOrg.length);
    // Multi-tenant: refused before the owner is looked at, having read nothing (S4b).
    const multi = bare(driver, [...SHARING, nullOwner], "multi-tenant");
    for (const identity of withoutOrg) {
      await expect(multi.store.delete(nullOwner.id, { identity }), JSON.stringify(identity)).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
    }
    expect(multi.loads.count).toBe(0);
    await expect(store.delete(nullOwner.id)).rejects.toThrow();
  });
});

describe("opensearch: list and delete hand the caller to the Elasticsearch driver it wraps", () => {
  it("forwards the identity on both calls", async () => {
    const store = Object.create(OpenSearchMemoryStore.prototype) as MemoryStore & Record<string, unknown>;
    const inner = { list: vi.fn(async () => []), delete: vi.fn(async () => false) };
    store["inner"] = inner;
    await store.list("workspace", { identity: GLOBEX });
    await store.delete("mem_x", { identity: GLOBEX, redactContent: true });
    expect(inner.list).toHaveBeenCalledWith("workspace", { identity: GLOBEX });
    expect(inner.delete).toHaveBeenCalledWith("mem_x", { identity: GLOBEX, redactContent: true });
  });
});
