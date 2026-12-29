/**
 * A `multi-tenant` store's reads, and an identity that names no id:
 *
 * - Fail closed anywhere an ownerId without an org could reach more than one tenant: a `list` whose
 *   identity, or a `search` whose query, names an owner, workspace, agent or session but no `orgId` (absent, `null` or `""`)
 *   throws before the store is read, with the error `delete` throws. That error is now `MemoryScopeError`
 *   (`code: "MEMORY_SCOPE"`, `operation`), since `MemoryDeleteScopeError` would mislead on a `list`; the old name stays
 *   exported, the same class.
 * - An empty identity (`{}`, `undefined`, `null`, every id `null` or `""`) on `list`, `search` or
 *   `delete` throws `MemoryIdentityRequiredError` before the store is read; for `search`, a query whose ids are all absent,
 *   `null` or `""`.
 * - In a `single-org` store `{ orgId: "" }` still owns an `org` record whose `orgId` is `""`, a
 *   documented edge case; a `multi-tenant` store refuses that identity.
 *
 * In `"single-org"`, an ordinary org-less identity sees only matching org-less and global records. The platform
 * administrator's `allTenants: true` on `list` preserves the absent-org wildcard. Covered: the gate's helpers, the
 * in-memory, file and SQLite-vector stores, every backend driver built by its
 * constructor (its service stubbed, `loadAll()` counted), the tenant view, and the conformance kit's expectations.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import * as memory from "./index.js";
import {
  AzureAISearchMemoryStore,
  CassandraMemoryStore,
  ChromaMemoryStore,
  DatabricksVectorSearchMemoryStore,
  ElasticMemoryStore,
  FaissMemoryStore,
  FalkorDbMemoryStore,
  FileMemoryStore,
  InMemoryMemoryStore,
  KuzuLocalMemoryStore,
  KuzuMemoryStore,
  LanceDbMemoryStore,
  MemgraphMemoryStore,
  MilvusMemoryStore,
  MochowMemoryStore,
  MongoDbMemoryStore,
  MySqlMemoryStore,
  Neo4jMemoryStore,
  NeptuneAnalyticsMemoryStore,
  NeptuneMemoryStore,
  OpenSearchMemoryStore,
  PgVectorMemoryStore,
  PineconeMemoryStore,
  QdrantMemoryStore,
  RedisMemoryStore,
  S3VectorsMemoryStore,
  SqliteVectorMemoryStore,
  TrajectDbMemoryStore,
  TurbopufferMemoryStore,
  UpstashVectorMemoryStore,
  WeaviateMemoryStore,
  createMemoryRecord,
  createTenantScopedMemoryStore,
  memoryAuditedDeleteCall,
  memoryCallerList,
  memoryCallerMayDelete,
  memoryCallerMayDeleteId,
  MemoryDeleteScopeError,
  MemoryIdentityRequiredError,
  memorySnapshotBundleFingerprint,
  runMemoryStoreConformance,
  type MemoryQuery,
  type MemoryRecord,
  type MemoryScopeIdentity,
  type MemorySnapshotBundle,
  type MemoryStore,
  type MemoryStoreEmbeddingOptions,
  type MemoryTenancy
} from "./index.js";
import { createForgeEmbedder } from "./testing/forge-embedder.js";

/** The two names this round adds; read from the module so the file loads where they do not exist yet. */
const gate = memory as unknown as {
  readonly MemoryScopeError?: new (message: string, operation?: string) => Error;
  readonly memoryCallerQuery?: <Q>(query: Q, tenancy?: MemoryTenancy) => Q;
};
const memoryCallerQuery = <Q>(query: Q, tenancy?: MemoryTenancy): Q => {
  if (gate.memoryCallerQuery === undefined) throw new TypeError("memoryCallerQuery is not exported");
  return gate.memoryCallerQuery(query, tenancy);
};

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-identity-scope-"));
  dirs.push(dir);
  return dir;
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const base = { tags: ["identity-scope"], importance: 0.5 };
const CORPUS: Readonly<Record<string, RecordInput>> = {
  ADA_ACME: { ...base, scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME user note" },
  ADA_GLOBEX: { ...base, scope: "user", ownerId: "ada", orgId: "globex", content: "ADA-GLOBEX user note" },
  ADA_NO_ORG: { ...base, scope: "user", ownerId: "ada", content: "ADA-NO-ORG user note" },
  BOT_ACME: { ...base, scope: "agent", agentId: "bot", orgId: "acme", content: "BOT-ACME agent note" },
  BOT_GLOBEX: { ...base, scope: "agent", agentId: "bot", orgId: "globex", content: "BOT-GLOBEX agent note" },
  ACME_ORG: { ...base, scope: "org", orgId: "acme", content: "ACME org note" },
  SHARED: { ...base, scope: "global", content: "SHARED handbook note" }
};
const RECORDS: readonly MemoryRecord[] = Object.values(CORPUS).map((input) => createMemoryRecord(input));
const TENANCIES: readonly MemoryTenancy[] = ["single-org", "multi-tenant"];
const SCOPES = ["user", "agent", "org", "global"] as const;
const contents = (records: readonly MemoryRecord[]): string[] => records.map((record) => record.content).sort();
const found = (results: readonly { readonly record: MemoryRecord }[]): string[] => contents(results.map((result) => result.record));

/** Identities that name an id below the organization and no organization: refused in multi-tenant. */
const NO_ORG: ReadonlyArray<readonly [string, MemoryScopeIdentity]> = [
  ["{ ownerId }", { ownerId: "ada" }],
  ["{ agentId }", { agentId: "bot" }],
  ["{ workspaceId }", { workspaceId: "support" }],
  ["{ sessionId }", { sessionId: "s1" }],
  ['{ ownerId, orgId: "" }', { ownerId: "ada", orgId: "" }],
  ["{ ownerId, orgId: null }", { ownerId: "ada", orgId: null } as unknown as MemoryScopeIdentity],
  ['{ ownerId, agentId, orgId: "" }', { ownerId: "ada", agentId: "bot", orgId: "" }]
];
/** What each ordinary NO_ORG identity sees in a single-org store: matching org-less records and the shared one. */
const SINGLE_ORG_SEES: Readonly<Record<string, readonly string[]>> = {
  "{ ownerId }": ["ADA-NO-ORG user note", "SHARED handbook note"],
  "{ agentId }": ["SHARED handbook note"],
  "{ workspaceId }": ["SHARED handbook note"],
  "{ sessionId }": ["SHARED handbook note"],
  '{ ownerId, orgId: "" }': ["ADA-NO-ORG user note", "SHARED handbook note"],
  "{ ownerId, orgId: null }": ["ADA-NO-ORG user note", "SHARED handbook note"],
  '{ ownerId, agentId, orgId: "" }': ["ADA-NO-ORG user note", "SHARED handbook note"]
};
/** Explicit administrator filters retain the absent-org wildcard, independently of ordinary tenant reads. */
const ALL_TENANTS_SEES: Readonly<Record<string, readonly string[]>> = {
  ...SINGLE_ORG_SEES,
  "{ ownerId }": ["ADA-ACME user note", "ADA-GLOBEX user note", "ADA-NO-ORG user note", "SHARED handbook note"],
  "{ agentId }": ["BOT-ACME agent note", "BOT-GLOBEX agent note", "SHARED handbook note"]
};
/** Identities that name no id: refused in multi-tenant; in single-org they see the shared record only. */
const EMPTY: ReadonlyArray<readonly [string, MemoryScopeIdentity | undefined]> = [
  ["{}", {}],
  ["undefined", undefined],
  ["null", null as unknown as MemoryScopeIdentity],
  ['{ orgId: "" }', { orgId: "" }],
  ["{ orgId: null }", { orgId: null } as unknown as MemoryScopeIdentity],
  ['{ ownerId: "" }', { ownerId: "" }],
  ['every id ""', { ownerId: "", orgId: "", workspaceId: "", agentId: "", sessionId: "" }],
  ["every id null", { ownerId: null, orgId: null, workspaceId: null, agentId: null, sessionId: null } as unknown as MemoryScopeIdentity]
];
const ADA_ACME: MemoryScopeIdentity = { ownerId: "ada", orgId: "acme" };
const ADA_ACME_SEES = ["ACME org note", "ADA-ACME user note", "ADA-NO-ORG user note", "SHARED handbook note"];
const scopeRefusal = (operation: string) => ({ code: "MEMORY_SCOPE", name: "MemoryScopeError", operation });
const identityRefusal = (operation: string) => ({ code: "MEMORY_IDENTITY_REQUIRED", name: "MemoryIdentityRequiredError", operation });
/** A query for every scope that names `identity`'s ids (each present key, as given). */
const queryFor = (identity: MemoryScopeIdentity | undefined): MemoryQuery =>
  ({ text: "note", scopes: [...SCOPES], limit: 20, ...(identity !== null && typeof identity === "object" ? identity : {}) }) as MemoryQuery;
async function caught(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("the errors", () => {
  it("MemoryScopeError is MemoryDeleteScopeError renamed: one class, code MEMORY_SCOPE, and the call it refused", () => {
    expect(gate.MemoryScopeError, "MemoryScopeError is exported").toBeTypeOf("function");
    expect(MemoryDeleteScopeError).toBe(gate.MemoryScopeError);
    const error = new MemoryDeleteScopeError("a delete's identity names no organization");
    expect(error).toBeInstanceOf(gate.MemoryScopeError!);
    expect(error).toMatchObject({ name: "MemoryScopeError", code: "MEMORY_SCOPE", operation: "delete", message: "a delete's identity names no organization" });
    expect(new gate.MemoryScopeError!("m", "search")).toMatchObject({ operation: "search" });
  });

  it("MemoryIdentityRequiredError names an empty identity, and a search's query", () => {
    const empty = new (MemoryIdentityRequiredError as unknown as new (operation: string, empty?: boolean) => Error)("list", true);
    expect(empty.message).toMatch(/list acts for one tenant, and this identity names none: each of its ids is absent, null or ""\. .*allTenants: true\.$/);
    const search = new (MemoryIdentityRequiredError as unknown as new (operation: string, empty?: boolean) => Error)("search", true);
    expect(search).toMatchObject(identityRefusal("search"));
    expect(search.message).toMatch(/search acts for one tenant, and this query names none.*Name the tenant's ids in the query, with its orgId\.$/);
  });
});

describe("the gate's helpers", () => {
  it("memoryCallerList: multi-tenant refuses an identity naming no orgId (MemoryScopeError) and one naming no id (MemoryIdentityRequiredError) before load; single-org hides org-tagged records", async () => {
    for (const [label, identity] of [...NO_ORG, ...EMPTY]) {
      let loads = 0;
      const load = () => {
        loads += 1;
        return [...RECORDS];
      };
      const error = await caught(() => memoryCallerList({ identity }, load, "multi-tenant"));
      expect(error, label).toMatchObject(NO_ORG.some(([name]) => name === label) ? scopeRefusal("list") : identityRefusal("list"));
      expect(loads, `${label}: refused before load`).toBe(0);
      const expected = SINGLE_ORG_SEES[label] ?? ["SHARED handbook note"];
      expect(contents(await memoryCallerList({ identity }, load, "single-org")), label).toEqual(expected);
      expect(contents(await memoryCallerList({ identity }, load)), `${label}: left out`).toEqual(expected);
      // The platform administrator's allTenants: true retains its own cross-org expected set.
      const administratorExpected = ALL_TENANTS_SEES[label] ?? ["SHARED handbook note"];
      expect(contents(await memoryCallerList({ identity, allTenants: true }, load, "multi-tenant")), `${label}: allTenants`).toEqual(administratorExpected);
    }
    expect(contents(await memoryCallerList({ identity: ADA_ACME }, () => [...RECORDS], "multi-tenant"))).toEqual(ADA_ACME_SEES);
  });

  it("memoryCallerQuery: single-org returns an equal copy (S4c: its scopes and ids passed the boundary); multi-tenant checks it before the store is read and returns a copy", () => {
    for (const [label, identity] of [...NO_ORG, ...EMPTY]) {
      const query = queryFor(identity);
      for (const given of [memoryCallerQuery(query, "single-org"), memoryCallerQuery(query)]) {
        expect(given, label).not.toBe(query);
        expect(given, label).toEqual(query);
      }
      const error = (() => {
        try {
          memoryCallerQuery(query, "multi-tenant");
        } catch (thrown) {
          return thrown;
        }
        return undefined;
      })();
      expect(error, label).toMatchObject(NO_ORG.some(([name]) => name === label) ? scopeRefusal("search") : identityRefusal("search"));
    }
    const named = queryFor(ADA_ACME);
    const checked = memoryCallerQuery(named, "multi-tenant");
    expect(checked).not.toBe(named);
    expect(checked).toEqual(named);
    expect(() => memoryCallerQuery(named, "hosted" as MemoryTenancy)).toThrow(TypeError);
  });

  it("memoryCallerQuery reads each field of the query once: a getter cannot pass the check with an org and the search with none", () => {
    let reads = 0;
    const query = {
      text: "note",
      scopes: ["user"],
      ownerId: "ada",
      get orgId(): string | undefined {
        reads += 1;
        return reads === 1 ? "acme" : undefined;
      }
    } as unknown as MemoryQuery;
    const checked = memoryCallerQuery(query, "multi-tenant");
    expect(checked.orgId).toBe("acme");
    expect(checked.orgId).toBe("acme");
    expect(reads).toBe(1);
  });

  it("the delete helpers: an identity naming no id is MemoryIdentityRequiredError in multi-tenant, before anything loads; false in single-org", async () => {
    const record = RECORDS[0]!;
    for (const [label, identity] of EMPTY) {
      expect(await caught(() => memoryCallerMayDelete(record, { identity }, "multi-tenant")), label).toMatchObject(identityRefusal("delete"));
      expect(await caught(() => memoryAuditedDeleteCall({ identity }, "multi-tenant")), label).toMatchObject(identityRefusal("delete"));
      let loads = 0;
      const load = async () => {
        loads += 1;
        return [...RECORDS];
      };
      expect(await caught(() => memoryCallerMayDeleteId(record.id, { identity }, load, "multi-tenant")), label).toMatchObject(identityRefusal("delete"));
      expect(loads, label).toBe(0);
      expect(memoryCallerMayDelete(record, { identity }, "single-org"), label).toBe(false);
      expect(await memoryCallerMayDeleteId(record.id, { identity }, load, "single-org"), label).toBe(false);
    }
    // An identity naming an id below the organization and no orgId: MemoryScopeError, as before, now under its new name.
    expect(await caught(() => memoryCallerMayDelete(record, { identity: { ownerId: "ada" } }, "multi-tenant"))).toMatchObject(scopeRefusal("delete"));
  });
});

/** A real store whose reads are counted: `reads()` is how many times it read its records. */
interface RealStore {
  readonly name: string;
  create(tenancy: MemoryTenancy): Promise<{ readonly store: MemoryStore; reads(): number }>;
}
const NO_LEGS = { embedder: null, lexical: null } as const;
function countCalls(target: object, method: string): () => number {
  let calls = 0;
  const holder = target as Record<string, unknown>;
  const original = holder[method] as (...args: unknown[]) => unknown;
  holder[method] = function (this: unknown, ...args: unknown[]) {
    calls += 1;
    return original.apply(this, args);
  };
  return () => calls;
}
const REAL: readonly RealStore[] = [
  {
    name: "in-memory",
    async create(tenancy) {
      const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy });
      const records = (store as unknown as { records: Map<string, MemoryRecord> }).records;
      const values = countCalls(records, "values"), get = countCalls(records, "get");
      return { store, reads: () => values() + get() };
    }
  },
  {
    name: "file",
    async create(tenancy) {
      const store = new FileMemoryStore(path.join(await scratchDir(), "memory.json"), { ...NO_LEGS, tenancy });
      return { store, reads: countCalls(store, "load") };
    }
  },
  {
    name: "sqlite-vector",
    async create(tenancy) {
      const store = await SqliteVectorMemoryStore.open(path.join(await scratchDir(), "memory.db"), { ...NO_LEGS, tenancy });
      return { store, reads: countCalls(store, "loadAll") };
    }
  },
  {
    name: "trajectdb",
    async create(tenancy) {
      const store = await TrajectDbMemoryStore.open(path.join(await scratchDir(), "memory.tedge"), { ...NO_LEGS, tenancy });
      return { store, reads: countCalls(store, "loadAll") };
    }
  }
];
/**
 * A `multi-tenant` store's `put` refuses a record that names no `orgId`, so a corpus holding such records is
 * seeded as the platform administrator: on a `multi-tenant` store each record is minted as `put` mints it, then written with
 * the store's exact write (`putExact`, the drivers) or one snapshot restore (the in-memory, file and SQLite stores).
 */
async function putAllAsAdministrator(store: MemoryStore, inputs: ReadonlyArray<Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">>): Promise<MemoryRecord[]> {
  const written: MemoryRecord[] = [];
  if ((store as { readonly tenancy?: unknown }).tenancy !== "multi-tenant") {
    for (const input of inputs) written.push(await store.put(input));
    return written;
  }
  const records = inputs.map((input) => createMemoryRecord(input));
  const exact = (store as { putExact?: (given: MemoryRecord) => Promise<MemoryRecord> }).putExact;
  if (typeof exact === "function") {
    for (const record of records) written.push(await exact.call(store, record));
    return written;
  }
  const snapshots = store as unknown as { exportSnapshot(): Promise<MemorySnapshotBundle>; restoreSnapshot(bundle: MemorySnapshotBundle): Promise<unknown> };
  const bundle = await snapshots.exportSnapshot();
  const all = [...bundle.records, ...records];
  // A restore places records in the organizations they name only from a bundle whose sha256-v3
  // fingerprint covers each orgId, so the administrator's seed is sealed as one.
  const sealed = { ...bundle, records: all, fingerprintVersion: "sha256-v3" as const };
  await snapshots.restoreSnapshot({ ...sealed, fingerprint: memorySnapshotBundleFingerprint(sealed) });
  return records;
}

async function seed(store: MemoryStore): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  const written = await putAllAsAdministrator(store, Object.values(CORPUS));
  Object.keys(CORPUS).forEach((key, index) => (ids[key] = written[index]!.id));
  return ids;
}

describe.each(REAL)("the $name store", (real) => {
  it("multi-tenant: list, search and delete for an identity naming no orgId, or no id, throw before the store is read and change nothing", async () => {
    const { store, reads } = await real.create("multi-tenant");
    const ids = await seed(store);
    const before = contents(await store.list(undefined, { allTenants: true }));
    const readsBefore = reads();
    for (const [label, identity] of [...NO_ORG, ...EMPTY]) {
      const refusal = NO_ORG.some(([name]) => name === label) ? scopeRefusal : identityRefusal;
      for (const scope of [undefined, "user", "global"] as const) {
        expect(await caught(() => store.list(scope, { identity })), `${label} list ${scope}`).toMatchObject(refusal("list"));
      }
      expect(await caught(() => store.search(queryFor(identity))), `${label} search`).toMatchObject(refusal("search"));
      for (const id of [ids["ADA_NO_ORG"]!, ids["SHARED"]!, "mem_does_not_exist"]) {
        expect(await caught(() => store.delete(id, { identity })), `${label} delete`).toMatchObject(refusal("delete"));
      }
    }
    // A query that names no id at all (only text and scopes) names no tenant either.
    expect(await caught(() => store.search({ text: "note", scopes: ["global"] }))).toMatchObject(identityRefusal("search"));
    expect(reads() - readsBefore, "nothing was read").toBe(0);
    expect(contents(await store.list(undefined, { allTenants: true }))).toEqual(before);
  });

  it("multi-tenant: an identity that names one tenant reads and deletes as before", async () => {
    const { store } = await real.create("multi-tenant");
    const ids = await seed(store);
    expect(contents(await store.list(undefined, { identity: ADA_ACME }))).toEqual(ADA_ACME_SEES);
    expect(found(await store.search(queryFor(ADA_ACME)))).toEqual(ADA_ACME_SEES);
    expect(found(await store.search({ text: "note", scopes: ["org", "global"], orgId: "acme", limit: 20 }))).toEqual(["ACME org note", "SHARED handbook note"]);
    expect(contents(await store.list(undefined, { identity: { ownerId: "ada" }, allTenants: true })), "allTenants: a filter, not refused").toEqual(ALL_TENANTS_SEES["{ ownerId }"]);
    expect(await store.delete(ids["ADA_ACME"]!, { identity: ADA_ACME })).toBe(true);
  });

  it("single-org: org-less reads exclude org-tagged records; delete keeps its ownership rule", async () => {
    const { store } = await real.create("single-org");
    const ids = await seed(store);
    for (const [label, identity] of [...NO_ORG, ...EMPTY]) {
      const expected = SINGLE_ORG_SEES[label] ?? ["SHARED handbook note"];
      expect(contents(await store.list(undefined, { identity })), `${label} list`).toEqual(expected);
      expect(found(await store.search(queryFor(identity))), `${label} search`).toEqual(expected);
      expect(await store.delete(ids["SHARED"]!, { identity }), `${label} delete`).toBe(false);
    }
    expect(found(await store.search({ text: "note", scopes: [...SCOPES], limit: 20 }))).toEqual(["SHARED handbook note"]);
    expect(await store.delete(ids["ADA_GLOBEX"]!, { identity: { ownerId: "ada" } }), "an identity naming no orgId owns no record that names one").toBe(false);
    expect(await store.delete(ids["ADA_NO_ORG"]!, { identity: { ownerId: "ada" } }), "it owns its records that name none").toBe(true);
  });
});

describe("an org record whose orgId is \"\" (restoreSnapshot takes one; put refuses it)", () => {
  async function storeWithEmptyOrgRecord(tenancy: MemoryTenancy): Promise<{ readonly store: InMemoryMemoryStore; readonly id: string }> {
    const seedStore = new InMemoryMemoryStore(NO_LEGS);
    await seedStore.put({ ...base, scope: "org", orgId: "x", content: "an org note" });
    const exported = JSON.parse(JSON.stringify(await seedStore.exportSnapshot())) as MemorySnapshotBundle;
    const records = exported.records.map((record) => ({ ...record, orgId: "" }) as MemoryRecord);
    const bundle = { ...exported, records, fingerprint: memorySnapshotBundleFingerprint({ ...exported, records }) };
    const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy });
    await store.restoreSnapshot(bundle);
    return { store, id: records[0]!.id };
  }

  it("single-org: { orgId: \"\" } owns it, a documented edge case (one organization has no tenant boundary for \"\" to cross)", async () => {
    const { store, id } = await storeWithEmptyOrgRecord("single-org");
    expect(contents(await store.list(undefined, { identity: { orgId: "" } }))).toEqual(["an org note"]);
    expect(await store.delete(id, { identity: { orgId: "" } })).toBe(true);
  });

  it("multi-tenant: { orgId: \"\" } names no tenant, so list, search and delete are refused and the record stays", async () => {
    const { store, id } = await storeWithEmptyOrgRecord("multi-tenant");
    expect(await caught(() => store.list(undefined, { identity: { orgId: "" } }))).toMatchObject(identityRefusal("list"));
    expect(await caught(() => store.search({ text: "note", scopes: ["org"], orgId: "" }))).toMatchObject(identityRefusal("search"));
    expect(await caught(() => store.delete(id, { identity: { orgId: "" } }))).toMatchObject(identityRefusal("delete"));
    expect(contents(await store.list(undefined, { allTenants: true }))).toEqual(["an org note"]);
  });
});

/** A driver's service: any use of it is counted and throws. */
function service(): { readonly handle: never; readonly uses: { count: number } } {
  const uses = { count: 0 };
  const reached = (): never => {
    uses.count += 1;
    throw new Error("service reached");
  };
  const target: () => void = function stub() {};
  const handle = new Proxy(target, { get: (_t, key) => (key === "then" ? undefined : reached), apply: reached, construct: reached }) as never;
  return { handle, uses };
}
type Build = (options: MemoryStoreEmbeddingOptions, s: ReturnType<typeof service>) => MemoryStore;
const make = (driver: unknown, ...before: unknown[]) => (o: MemoryStoreEmbeddingOptions, s: ReturnType<typeof service>, ...after: unknown[]) =>
  new (driver as new (...a: unknown[]) => MemoryStore)(...before, s.handle, o, ...after);
const DRIVERS: ReadonlyArray<readonly [string, Build]> = [
  ["azure-ai-search", make(AzureAISearchMemoryStore)],
  ["cassandra", make(CassandraMemoryStore)],
  ["chroma", make(ChromaMemoryStore)],
  ["databricks-vector-search", make(DatabricksVectorSearchMemoryStore)],
  ["elasticsearch", make(ElasticMemoryStore)],
  ["faiss", make(FaissMemoryStore, "/nonexistent/faiss.json")],
  ["falkordb", make(FalkorDbMemoryStore)],
  ["kuzu (server)", make(KuzuMemoryStore)],
  ["kuzu (embedded)", (o, s) => make(KuzuLocalMemoryStore, "/nonexistent/kuzu")(o, s, undefined)],
  ["lancedb", (o, s) => make(LanceDbMemoryStore)(o, s, false)],
  ["memgraph", make(MemgraphMemoryStore)],
  ["milvus", make(MilvusMemoryStore)],
  ["mochow", make(MochowMemoryStore)],
  ["mongodb", make(MongoDbMemoryStore)],
  ["mysql", make(MySqlMemoryStore)],
  ["neo4j", make(Neo4jMemoryStore)],
  ["neptune-analytics", make(NeptuneAnalyticsMemoryStore)],
  ["neptune", make(NeptuneMemoryStore)],
  ["pgvector (and supabase, which opens it)", make(PgVectorMemoryStore)],
  ["pinecone", make(PineconeMemoryStore)],
  ["qdrant", make(QdrantMemoryStore)],
  ["redis (and valkey)", make(RedisMemoryStore)],
  ["s3-vectors", make(S3VectorsMemoryStore)],
  ["sqlite-vector", (o, s) => make(SqliteVectorMemoryStore)(o, s, false)],
  ["trajectdb", make(TrajectDbMemoryStore)],
  ["turbopuffer", make(TurbopufferMemoryStore)],
  ["upstash-vector", make(UpstashVectorMemoryStore)],
  ["weaviate", make(WeaviateMemoryStore)],
  ["opensearch (its Elasticsearch store's)", (o, s) => new (OpenSearchMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(make(ElasticMemoryStore)(o, s), "2.19.0")]
];

/** A driver built by its constructor, its `loadAll()` answering the corpus and counted; OpenSearch's is its inner store's. */
function driverStore(build: Build, tenancy: MemoryTenancy) {
  const backend = service();
  const store = build({ ...NO_LEGS, tenancy }, backend);
  const reads = { count: 0 };
  const reader = (store as unknown as { inner?: Record<string, unknown> }).inner ?? (store as unknown as Record<string, unknown>);
  reader["loadAll"] = async () => {
    reads.count += 1;
    return RECORDS.map((record) => ({ ...record }));
  };
  if (store instanceof PgVectorMemoryStore) {
    reader["client"] = {
      query: async (sql: string, payload: unknown) => {
        if (!sql.includes("json_agg(record ORDER BY seq)")) {
          backend.uses.count += 1;
          throw new Error("service reached");
        }
        reads.count += 1;
        const scope = Array.isArray(payload) ? payload[0] : undefined;
        return RECORDS.filter((record) => scope === undefined || record.scope === scope).map((record) => ({ ...record }));
      }
    };
  }
  return { store, reads, backend };
}

describe.each(TENANCIES)("%s: list and search on every backend driver, for an identity naming no orgId or no id", (tenancy) => {
  it.each(DRIVERS)("%s", async (_name, build) => {
    for (const [label, identity] of [...NO_ORG, ...EMPTY]) {
      const refusal = NO_ORG.some(([name]) => name === label) ? scopeRefusal : identityRefusal;
      const expected = SINGLE_ORG_SEES[label] ?? ["SHARED handbook note"];
      {
        const { store, reads, backend } = driverStore(build, tenancy);
        const answer = await caught(async () => contents(await store.list(undefined, { identity })));
        if (tenancy === "multi-tenant") {
          expect(answer, `${label} list`).toMatchObject(refusal("list"));
          expect([reads.count, backend.uses.count], `${label} list: nothing read`).toEqual([0, 0]);
        } else {
          expect(answer, `${label} list`).toBeUndefined();
          expect(contents(await store.list(undefined, { identity })), `${label} list`).toEqual(expected);
        }
      }
      {
        const { store, reads, backend } = driverStore(build, tenancy);
        const error = await caught(() => store.search(queryFor(identity)));
        if (tenancy === "multi-tenant") {
          expect(error, `${label} search`).toMatchObject(refusal("search"));
          expect([reads.count, backend.uses.count], `${label} search: nothing read`).toEqual([0, 0]);
        } else {
          // Not refused: the search goes on into the driver, which reads its records or reaches its service.
          expect((error as { code?: unknown } | undefined)?.code, `${label} search`).toBeUndefined();
          expect(reads.count + backend.uses.count, `${label} search went on`).toBeGreaterThan(0);
        }
      }
      {
        const { store, reads, backend } = driverStore(build, tenancy);
        const error = await caught(() => store.delete(RECORDS[0]!.id, { identity }));
        if (tenancy === "multi-tenant") {
          expect(error, `${label} delete`).toMatchObject(refusal("delete"));
          expect([reads.count, backend.uses.count], `${label} delete: nothing read`).toEqual([0, 0]);
        } else {
          expect((error as { code?: unknown } | undefined)?.code, `${label} delete`).toBeUndefined();
        }
      }
    }
  });
});

describe.each(TENANCIES)("%s: a search whose query names one tenant goes on into every backend driver", (tenancy) => {
  it.each(DRIVERS)("%s", async (_name, build) => {
    const { store, reads, backend } = driverStore(build, tenancy);
    const error = await caught(() => store.search(queryFor(ADA_ACME)));
    expect((error as { code?: unknown } | undefined)?.code).toBeUndefined();
    expect(reads.count + backend.uses.count).toBeGreaterThan(0);
  });
});

describe("the tenant view", () => {
  const stores: ReadonlyArray<readonly [string, MemoryTenancy]> = [
    ["over a single-org store, made multi-tenant", "single-org"],
    ["over a multi-tenant store", "multi-tenant"]
  ];
  it.each(stores)("multi-tenant %s: list, search, delete and redaction refuse an identity naming no orgId, or no id, before the store is read", async (_label, storeTenancy) => {
    const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: storeTenancy });
    const ids = await seed(store);
    const calls: string[] = [];
    for (const method of ["list", "search", "delete", "redactMemoryOperations"] as const) {
      const original = (store[method] as (...args: unknown[]) => Promise<unknown>).bind(store);
      (store as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
        calls.push(method);
        return original(...args);
      };
    }
    for (const [label, identity] of [...NO_ORG, ...EMPTY.filter(([, given]) => given !== undefined && given !== null)]) {
      const refusal = NO_ORG.some(([name]) => name === label) ? scopeRefusal : identityRefusal;
      const view = createTenantScopedMemoryStore(store, identity!, { tenancy: "multi-tenant" });
      expect(await caught(() => view.list()), `${label} list`).toMatchObject(refusal("list"));
      expect(await caught(() => view.search({ text: "note", scopes: [...SCOPES], limit: 20 })), `${label} search`).toMatchObject(refusal("search"));
      expect(await caught(() => view.delete(ids["SHARED"]!)), `${label} delete`).toMatchObject(refusal("delete"));
      const redact = (view as unknown as { redactMemoryOperations(id: string): Promise<number> }).redactMemoryOperations;
      expect(await caught(() => redact(ids["SHARED"]!)), `${label} redaction`).toMatchObject(refusal("delete"));
      // A record that supersedes another is refused as a write the identity may not make. A global one is refused first, as a
      // multi-tenant put, naming no orgId or naming one (only the administrator writes a global record), before its supersedes link is read.
      const noOrg = await caught(() => view.put({ ...base, scope: "global", content: "a new handbook", metadata: { supersedes: [ids["SHARED"]!] } }));
      expect(noOrg, `${label} put naming no org`).toMatchObject({ name: "MemoryScopeError", code: "MEMORY_SCOPE", operation: "put" });
      const named = await caught(() => view.put({ ...base, scope: "global", orgId: "acme", content: "a new handbook", metadata: { supersedes: [ids["SHARED"]!] } }));
      expect(named, `${label} put of a global record naming an org`).toMatchObject({ name: "MemoryScopeError", code: "MEMORY_SCOPE", operation: "put" });
    }
    expect(calls, "the store was not read").toEqual([]);
  });

  it("single-org: a view for an org-less identity sees only matching org-less and global records", async () => {
    const store = new InMemoryMemoryStore(NO_LEGS);
    await seed(store);
    for (const [label, identity] of [...NO_ORG, ...EMPTY.filter(([, given]) => given !== undefined && given !== null)]) {
      const view = createTenantScopedMemoryStore(store, identity!);
      const expected = SINGLE_ORG_SEES[label] ?? ["SHARED handbook note"];
      expect(contents(await view.list()), `${label} list`).toEqual(expected);
      expect(found(await view.search({ text: "note", scopes: [...SCOPES], limit: 20 })), `${label} search`).toEqual(expected);
    }
  });

  it("multi-tenant: a view that names one tenant lists and searches what it sees", async () => {
    const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: "multi-tenant" });
    await seed(store);
    const view = createTenantScopedMemoryStore(store, ADA_ACME);
    expect(contents(await view.list())).toEqual(ADA_ACME_SEES);
    expect(found(await view.search({ text: "note", scopes: [...SCOPES], limit: 20 }))).toEqual(ADA_ACME_SEES);
  });
});

describe("the conformance kit's expectations in a multi-tenant run", () => {
  const LEGS = { embedder: createForgeEmbedder(32) };
  const subject = (name: string, wrap: (store: InMemoryMemoryStore) => MemoryStore, asked: MemoryQuery[] = []) => ({
    name,
    legs: "none" as const,
    async create(options: MemoryStoreEmbeddingOptions, bundle: MemorySnapshotBundle) {
      const store = new InMemoryMemoryStore(options);
      await store.restoreSnapshot(bundle);
      const wrapped = wrap(store);
      return {
        put: (input: RecordInput, opts?: never) => wrapped.put(input, opts),
        search: (query: MemoryQuery) => {
          asked.push(query);
          return wrapped.search(query);
        },
        list: wrapped.list.bind(wrapped),
        delete: wrapped.delete.bind(wrapped)
      } as MemoryStore;
    }
  });
  /** A store that takes an identity naming no id for an empty identity, as every store did before empty identities were refused. */
  const answersEmpty = (store: InMemoryMemoryStore): MemoryStore => {
    const named = (options: unknown) => {
      const identity = options !== null && typeof options === "object" && "identity" in options ? (options as { identity?: unknown }).identity : undefined;
      return identity !== null && typeof identity === "object" && Object.values(identity).some((value) => value !== undefined && value !== null && value !== "");
    };
    const hasKey = (options: unknown) => options !== null && typeof options === "object" && "identity" in options;
    return {
      put: (input, opts) => store.put(input, opts),
      search: (query) => store.search(query),
      list: async (scope, options) => (hasKey(options) && !named(options) ? (await store.list(scope, { allTenants: true })).filter((record) => record.scope === "global") : store.list(scope, options)),
      delete: async (id, options) => (hasKey(options) && !named(options) ? false : store.delete(id, options))
    };
  };

  it("the reference passes, and every search the kit makes names an organization", async () => {
    const asked: MemoryQuery[] = [];
    const report = await runMemoryStoreConformance(subject("reference", (store) => store, asked), { ...LEGS, tenancy: "multi-tenant" });
    expect(report.reasons).toEqual([]);
    expect(report.verdict).toBe("PASS-BASE-ONLY");
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter((query) => typeof query.orgId !== "string" || query.orgId.length === 0)).toEqual([]);
  });

  it("a store that answers the two empty callers as an empty identity fails both identity arms", async () => {
    const report = await runMemoryStoreConformance(subject("answers-empty", answersEmpty), { ...LEGS, tenancy: "multi-tenant" });
    expect(report.verdict).toBe("FAIL");
    expect(report.reasons).toEqual([
      "arm identity-list expected identical and observed different",
      "arm identity-delete expected identical and observed different"
    ]);
  });

  it("single-org: unchanged; the same store passes, and the kit's searches are the ones it made before", async () => {
    const asked: MemoryQuery[] = [];
    expect((await runMemoryStoreConformance(subject("answers-empty", answersEmpty, asked), { ...LEGS, tenancy: "single-org" })).verdict).toBe("PASS-BASE-ONLY");
    expect(asked.filter((query) => query.scopes.includes("agent") && query.orgId !== undefined)).toEqual([]);
  });
});
