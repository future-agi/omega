/**
 * The explicit tenancy mode: a record that names no organization
 * must not be admin-only everywhere, which would break a single-organization install. Every store takes `tenancy`, read
 * once when it is created, and so does the tenant view; nothing is inferred from the records.
 *
 * - `"single-org"` (the default): a record that names no `orgId` belongs to its owner, as before, and an identity
 *   that names no `orgId` is accepted. A record that names an `orgId` is the identity's own only when the identity names
 *   that same `orgId`, so an identity with no organization owns no organization's record and one organization's
 *   identity never owns another's.
 * - `"multi-tenant"`: an identity that names an owner, workspace, agent or session but no `orgId` is refused
 *   with `MemoryScopeError` (first named `MemoryDeleteScopeError`) before the store is read, and a record that names no `orgId` is no identity's own.
 *
 * Covered here: the option's values; every store keeping the mode it was created with (the in-memory and file stores,
 * every backend driver through its own constructor, OpenSearch through the Elasticsearch store it wraps); the rule in
 * both modes on the in-memory, file and SQLite-vector stores (real) and on every other driver (built by its constructor,
 * with `loadAll()` answered here, so an admitted delete goes on into the driver and fails for want of a service); the
 * view; the conformance kit in both modes; a store reopened in the other mode, which changes and deletes nothing; and, in
 * a multi-tenant store, a restored `org` record whose `orgId` names no organization.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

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
  memoryCallerMayDelete,
  memoryCallerMayDeleteId,
  memorySnapshotBundleFingerprint,
  resolveMemoryTenancy,
  runMemoryStoreConformance,
  seedMemoryStoreExact,
  type MemoryDeleteOptions,
  type MemoryRecord,
  type MemoryScopeIdentity,
  type MemorySnapshotBundle,
  type MemoryStore,
  type MemoryStoreEmbeddingOptions,
  type MemoryTenancy
} from "./index.js";
import { createForgeEmbedder } from "./testing/forge-embedder.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-tenancy-mode-"));
  dirs.push(dir);
  return dir;
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const base = { tags: ["tenancy"], importance: 0.5 };
const CORPUS: Readonly<Record<string, RecordInput>> = {
  ADA_ACME: { ...base, scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME user note" },
  ADA_GLOBEX: { ...base, scope: "user", ownerId: "ada", orgId: "globex", content: "ADA-GLOBEX user note" },
  ADA_NO_ORG: { ...base, scope: "user", ownerId: "ada", content: "ADA-NO-ORG user note" },
  BOT_NO_ORG: { ...base, scope: "agent", agentId: "bot", content: "BOT-NO-ORG agent lesson" },
  WSA_ACME: { ...base, scope: "workspace", workspaceId: "wsA", orgId: "acme", content: "WSA-ACME workspace note" },
  SHARED: { ...base, scope: "global", content: "SHARED handbook" }
};
type Target = keyof typeof CORPUS | "UNKNOWN";

/** What a delete did: removed the record, kept it (`false`), refused the call, or let it into a driver with no service. */
type Outcome = "deleted" | "kept" | "refused" | "admitted";
async function outcome(call: () => Promise<boolean>): Promise<Outcome> {
  try {
    return (await call()) ? "deleted" : "kept";
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return code === "MEMORY_SCOPE" || code === "MEMORY_IDENTITY_REQUIRED" ? "refused" : "admitted";
  }
}

const NO_ORG = (identity: MemoryScopeIdentity) => identity as MemoryScopeIdentity;
/** [identity, target, single-org, multi-tenant]: "own" is deleted by a real store and admitted into a stub driver. */
const CASES: ReadonlyArray<readonly [string, MemoryScopeIdentity, Target, "own" | "kept", "own" | "kept" | "refused"]> = [
  ["ada, no org", NO_ORG({ ownerId: "ada" }), "ADA_NO_ORG", "own", "refused"],
  ["ada, no org", NO_ORG({ ownerId: "ada" }), "ADA_ACME", "kept", "refused"],
  ["ada, no org", NO_ORG({ ownerId: "ada" }), "ADA_GLOBEX", "kept", "refused"],
  ["ada, no org", NO_ORG({ ownerId: "ada" }), "SHARED", "kept", "refused"],
  ["ada, no org", NO_ORG({ ownerId: "ada" }), "UNKNOWN", "kept", "refused"],
  ["ada, orgId ''", NO_ORG({ ownerId: "ada", orgId: "" }), "ADA_NO_ORG", "own", "refused"],
  ["ada, orgId ''", NO_ORG({ ownerId: "ada", orgId: "" }), "ADA_ACME", "kept", "refused"],
  ["ada, orgId null", { ownerId: "ada", orgId: null } as unknown as MemoryScopeIdentity, "ADA_NO_ORG", "own", "refused"],
  ["ada, orgId null", { ownerId: "ada", orgId: null } as unknown as MemoryScopeIdentity, "ADA_GLOBEX", "kept", "refused"],
  ["bot, no org", NO_ORG({ agentId: "bot" }), "BOT_NO_ORG", "own", "refused"],
  ["wsA, no org", NO_ORG({ workspaceId: "wsA" }), "WSA_ACME", "kept", "refused"],
  ["ada in acme", { ownerId: "ada", orgId: "acme" }, "ADA_ACME", "own", "own"],
  ["ada in acme", { ownerId: "ada", orgId: "acme" }, "ADA_GLOBEX", "kept", "kept"],
  ["ada in acme", { ownerId: "ada", orgId: "acme" }, "ADA_NO_ORG", "own", "kept"],
  ["ada in globex", { ownerId: "ada", orgId: "globex" }, "ADA_GLOBEX", "own", "own"],
  ["ada in globex", { ownerId: "ada", orgId: "globex" }, "ADA_ACME", "kept", "kept"],
  ["bot in acme", { agentId: "bot", orgId: "acme" }, "BOT_NO_ORG", "own", "kept"],
  ["wsA in globex", { workspaceId: "wsA", orgId: "globex" }, "WSA_ACME", "kept", "kept"],
  ["acme alone", { orgId: "acme" }, "SHARED", "kept", "kept"],
  // An identity that names no id: an empty identity in single-org; refused in multi-tenant.
  ["empty identity", {}, "ADA_NO_ORG", "kept", "refused"]
];
const TENANCIES: readonly MemoryTenancy[] = ["single-org", "multi-tenant"];

describe("the tenancy option", () => {
  it("is single-org when left out, takes the two modes, and refuses any other value with a TypeError", () => {
    expect(resolveMemoryTenancy(undefined)).toBe("single-org");
    expect(resolveMemoryTenancy("single-org")).toBe("single-org");
    expect(resolveMemoryTenancy("multi-tenant")).toBe("multi-tenant");
    for (const value of ["multi_tenant", "Multi-Tenant", "", null, 1, true, {}, ["multi-tenant"]]) {
      expect(() => resolveMemoryTenancy(value), JSON.stringify(value)).toThrow(TypeError);
      expect(() => new InMemoryMemoryStore({ tenancy: value as MemoryTenancy }), JSON.stringify(value)).toThrow(/single-org" or "multi-tenant/);
    }
  });

  it("the helpers a custom store calls take the store's tenancy, single-org when left out", async () => {
    const noOrg = createMemoryRecord(CORPUS.ADA_NO_ORG!);
    const as = (identity: MemoryScopeIdentity): MemoryDeleteOptions => ({ identity });
    expect(memoryCallerMayDelete(noOrg, as({ ownerId: "ada" }))).toBe(true);
    expect(memoryCallerMayDelete(noOrg, as({ ownerId: "ada" }), "single-org")).toBe(true);
    expect(() => memoryCallerMayDelete(noOrg, as({ ownerId: "ada" }), "multi-tenant")).toThrow(/no orgId/);
    expect(memoryCallerMayDelete(noOrg, as({ ownerId: "ada", orgId: "acme" }), "multi-tenant")).toBe(false);
    expect(() => memoryCallerMayDelete(noOrg, as({ ownerId: "ada" }), "bogus" as MemoryTenancy)).toThrow(TypeError);
    let loads = 0;
    const load = async () => {
      loads += 1;
      return [noOrg];
    };
    expect(await memoryCallerMayDeleteId(noOrg.id, as({ ownerId: "ada" }), load)).toBe(true);
    await expect(memoryCallerMayDeleteId(noOrg.id, as({ ownerId: "ada" }), load, "multi-tenant")).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
    expect(loads).toBe(1);
  });
});

/**
 * A driver's service (its client, connection, transport, database or index class): any use of it is counted and
 * throws, so a delete that the gate let through is seen to reach it, whether the driver lets the error out or not.
 */
interface Service {
  readonly handle: never;
  readonly uses: { count: number };
}
function service(): Service {
  const uses = { count: 0 };
  const reached = (): never => {
    uses.count += 1;
    throw new Error("service reached");
  };
  const target: () => void = function stub() {};
  const proxied: unknown = new Proxy(target, {
    get: (_target, key) => (key === "then" ? undefined : reached),
    apply: reached,
    construct: reached
  });
  const handle = proxied as never;
  return { handle, uses };
}
/** Every backend driver, built by its own constructor with `options` and the service `s`, which none of them uses there. */
const DRIVERS: ReadonlyArray<readonly [string, (options: MemoryStoreEmbeddingOptions, s?: Service) => MemoryStore]> = [
  ["azure-ai-search", (o, s = service()) => new (AzureAISearchMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["cassandra", (o, s = service()) => new (CassandraMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["chroma", (o, s = service()) => new (ChromaMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["databricks-vector-search", (o, s = service()) => new (DatabricksVectorSearchMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["elasticsearch", (o, s = service()) => new (ElasticMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["faiss", (o, s = service()) => new (FaissMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)("/nonexistent/faiss.json", s.handle, o)],
  ["falkordb", (o, s = service()) => new (FalkorDbMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["kuzu (server)", (o, s = service()) => new (KuzuMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["kuzu (embedded)", (o, s = service()) => new (KuzuLocalMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)("/nonexistent/kuzu", s.handle, o, undefined)],
  ["lancedb", (o, s = service()) => new (LanceDbMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o, false)],
  ["memgraph", (o, s = service()) => new (MemgraphMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["milvus", (o, s = service()) => new (MilvusMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["mochow", (o, s = service()) => new (MochowMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["mongodb", (o, s = service()) => new (MongoDbMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["mysql", (o, s = service()) => new (MySqlMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["neo4j", (o, s = service()) => new (Neo4jMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["neptune-analytics", (o, s = service()) => new (NeptuneAnalyticsMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["neptune", (o, s = service()) => new (NeptuneMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["pgvector (and supabase, which opens it)", (o, s = service()) => new (PgVectorMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["pinecone", (o, s = service()) => new (PineconeMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["qdrant", (o, s = service()) => new (QdrantMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["redis (and valkey)", (o, s = service()) => new (RedisMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["s3-vectors", (o, s = service()) => new (S3VectorsMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["sqlite-vector", (o, s = service()) => new (SqliteVectorMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o, false)],
  ["trajectdb", (o, s = service()) => new (TrajectDbMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["turbopuffer", (o, s = service()) => new (TurbopufferMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["upstash-vector", (o, s = service()) => new (UpstashVectorMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  ["weaviate", (o, s = service()) => new (WeaviateMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o)],
  [
    "opensearch (keeps the Elasticsearch store's)",
    (o, s = service()) =>
      new (OpenSearchMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(
        new (ElasticMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(s.handle, o),
        "2.19.0"
      )
  ]
];
const tenancyOf = (store: MemoryStore): unknown => (store as unknown as { tenancy?: unknown }).tenancy;

describe("every store keeps the tenancy it was created with", () => {
  it("the in-memory and file stores", async () => {
    const file = path.join(await scratchDir(), "memory.json");
    expect(tenancyOf(new InMemoryMemoryStore())).toBe("single-org");
    expect(tenancyOf(new InMemoryMemoryStore({ tenancy: "multi-tenant" }))).toBe("multi-tenant");
    expect(tenancyOf(new FileMemoryStore(file))).toBe("single-org");
    expect(tenancyOf(new FileMemoryStore(file, { tenancy: "multi-tenant" }))).toBe("multi-tenant");
    expect(() => new FileMemoryStore(file, { tenancy: "hosted" as MemoryTenancy })).toThrow(TypeError);
  });

  it.each(DRIVERS)("%s", (_name, build) => {
    expect(tenancyOf(build({}))).toBe("single-org");
    expect(tenancyOf(build({ tenancy: "single-org" }))).toBe("single-org");
    expect(tenancyOf(build({ tenancy: "multi-tenant" }))).toBe("multi-tenant");
    expect(() => build({ tenancy: "multi_tenant" as MemoryTenancy })).toThrow(TypeError);
  });

  it("the option is read once, when the store is created", () => {
    let reads = 0;
    const options = {
      get tenancy(): MemoryTenancy {
        reads += 1;
        return reads === 1 ? "multi-tenant" : "single-org";
      }
    };
    const store = new InMemoryMemoryStore(options);
    expect(reads).toBe(1);
    expect(tenancyOf(store)).toBe("multi-tenant");
  });
});

/** A record of the corpus as a stub driver's `loadAll()` answers it. */
const RECORDS: Readonly<Record<string, MemoryRecord>> = Object.fromEntries(Object.entries(CORPUS).map(([key, input]) => [key, createMemoryRecord(input)]));

describe.each(TENANCIES)("%s: the delete rule on every backend driver, built by its constructor", (tenancy) => {
  it.each(DRIVERS)("%s", async (_name, build) => {
    for (const [label, identity, target, single, multi] of CASES) {
      const backend = service();
      const store = build({ tenancy }, backend);
      const reads = { count: 0 };
      // The OpenSearch store delegates to the Elasticsearch store it wraps, which reads the records.
      const reader = (store as unknown as { inner?: Record<string, unknown> }).inner ?? (store as unknown as Record<string, unknown>);
      reader["loadAll"] = async () => {
        reads.count += 1;
        return Object.values(RECORDS).map((record) => ({ ...record }));
      };
      const id = target === "UNKNOWN" ? "mem_does_not_exist" : RECORDS[target]!.id;
      const expected = (tenancy === "single-org" ? single : multi) === "own" ? "admitted" : tenancy === "single-org" ? single : multi;
      const answer = await outcome(() => store.delete(id, { identity }));
      // An admitted delete reached the service: some drivers let its error out, others swallow it and answer.
      expect(backend.uses.count > 0 ? "admitted" : answer, `${label} -> ${target}`).toBe(expected);
      if (expected !== "admitted") expect(backend.uses.count, `${label} -> ${target}: the service`).toBe(0);
      // A refusal reads nothing; a kept record was read once, by the gate; an admitted delete read at least that.
      if (expected === "refused") expect(reads.count, `${label} -> ${target}: reads`).toBe(0);
      else if (expected === "kept") expect(reads.count, `${label} -> ${target}: reads`).toBe(1);
      else expect(reads.count, `${label} -> ${target}: reads`).toBeGreaterThanOrEqual(1);
    }
  });
});

interface RealStore {
  readonly name: string;
  create(tenancy: MemoryTenancy | undefined, file?: string): Promise<MemoryStore>;
}
const NO_LEGS = { embedder: null, lexical: null } as const;
/** The two that have no operation log: an administrator's delete with an actor, and a snapshot, are not for them. */
const KEEPS_NO_LOG = new Set(["sqlite-vector", "trajectdb"]);
const REAL: readonly RealStore[] = [
  { name: "in-memory", create: async (tenancy) => new InMemoryMemoryStore({ ...NO_LEGS, ...(tenancy ? { tenancy } : {}) }) },
  {
    name: "file",
    create: async (tenancy, file) => new FileMemoryStore(file ?? path.join(await scratchDir(), "memory.json"), { ...NO_LEGS, ...(tenancy ? { tenancy } : {}) })
  },
  {
    name: "sqlite-vector",
    create: async (tenancy, file) =>
      SqliteVectorMemoryStore.open(file ?? path.join(await scratchDir(), "memory.db"), { ...NO_LEGS, ...(tenancy ? { tenancy } : {}) })
  },
  {
    name: "trajectdb",
    create: async (tenancy, file) =>
      TrajectDbMemoryStore.open(file ?? path.join(await scratchDir(), "memory.tedge"), { ...NO_LEGS, ...(tenancy ? { tenancy } : {}) })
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
// The administrator's read, in either mode: a multi-tenant store refuses a list with no identity (ruling on calls with no identity).
const contents = async (store: MemoryStore): Promise<string[]> => (await store.list(undefined, { allTenants: true })).map((record) => record.content).sort();

describe.each(REAL)("both modes on the $name store", (real) => {
  // 20 cases, each on a new store seeded with 6 records. The file store fsyncs every write, and under a full parallel run
  // that takes longer than the default 5 s.
  it.each(TENANCIES)("%s: each case deletes, keeps or refuses as the mode says, and nothing else moves", async (tenancy) => {
    for (const [label, identity, target, single, multi] of CASES) {
      const store = await real.create(tenancy);
      const ids = await seed(store);
      const before = await contents(store);
      const id = target === "UNKNOWN" ? "mem_does_not_exist" : ids[target]!;
      const want = tenancy === "single-org" ? single : multi;
      expect(await outcome(() => store.delete(id, { identity })), `${label} -> ${target}`).toBe(want === "own" ? "deleted" : want);
      const gone = want === "own" ? [CORPUS[target]!.content] : [];
      expect(await contents(store), `${label} -> ${target}`).toEqual(before.filter((content) => !gone.includes(content)));
    }
  }, 60_000);

  it.each(TENANCIES)("%s: allTenants does not depend on the mode: its filter's orgId narrows, and a store with no operation log refuses it", async (tenancy) => {
    const store = await real.create(tenancy);
    const ids = await seed(store);
    const actor = { userId: "dpo@platform" };
    const inAcme: MemoryDeleteOptions = { identity: { ownerId: "ada", orgId: "acme" }, allTenants: true, actor };
    if (KEEPS_NO_LOG.has(real.name)) {
      await expect(store.delete(ids["ADA_ACME"]!, inAcme)).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
      return;
    }
    expect(await store.delete(ids["ADA_GLOBEX"]!, inAcme)).toBe(false);
    expect(await store.delete(ids["ADA_ACME"]!, inAcme)).toBe(true);
    expect(await store.delete(ids["ADA_NO_ORG"]!, inAcme)).toBe(true);
    // A filter with no org reaches ada's note in globex; the shared handbook is still kept.
    expect(await store.delete(ids["SHARED"]!, { identity: { ownerId: "ada" }, allTenants: true, actor })).toBe(false);
    expect(await store.delete(ids["ADA_GLOBEX"]!, { identity: { ownerId: "ada" }, allTenants: true, actor })).toBe(true);
  });

  it("left out, the store is single-org: ada with no org deletes her note that names none, and only that", async () => {
    const store = await real.create(undefined);
    const ids = await seed(store);
    expect(await store.delete(ids["ADA_ACME"]!, { identity: { ownerId: "ada" } })).toBe(false);
    expect(await store.delete(ids["ADA_NO_ORG"]!, { identity: { ownerId: "ada" } })).toBe(true);
  });

  it("the tenant view takes the store's tenancy; it may be stricter, never looser", async () => {
    for (const tenancy of TENANCIES) {
      const store = await real.create(tenancy);
      const ids = await seed(store);
      const view = createTenantScopedMemoryStore(store, { ownerId: "ada" });
      if (tenancy === "single-org") {
        expect(await view.delete(ids["ADA_ACME"]!)).toBe(false);
        expect(await view.delete(ids["ADA_NO_ORG"]!)).toBe(true);
        // A multi-tenant view over a single-org store is stricter, and allowed.
        const strict = createTenantScopedMemoryStore(store, { agentId: "bot" }, { tenancy: "multi-tenant" });
        await expect(strict.delete(ids["BOT_NO_ORG"]!)).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
        expect(await contents(store)).toContain("BOT-NO-ORG agent lesson");
      } else {
        await expect(view.delete(ids["ADA_NO_ORG"]!)).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
        expect(() => createTenantScopedMemoryStore(store, { ownerId: "ada" }, { tenancy: "single-org" })).toThrow(/cannot be "single-org" over a "multi-tenant" store/);
        expect(await createTenantScopedMemoryStore(store, { ownerId: "ada", orgId: "acme" }).delete(ids["ADA_NO_ORG"]!)).toBe(false);
        expect(await contents(store)).toContain("ADA-NO-ORG user note");
      }
      expect(() => createTenantScopedMemoryStore(store, { ownerId: "ada" }, { tenancy: "nope" as MemoryTenancy })).toThrow(TypeError);
    }
  });
});

describe.each(REAL.filter((real) => real.name !== "in-memory"))("a $name store reopened in the other mode", (real) => {
  it("single-org, then multi-tenant: the records are unchanged, records that name no org become the administrator's, and nothing is deleted silently", async () => {
    const dir = await scratchDir();
    const file = path.join(dir, real.name === "file" ? "memory.json" : "memory.db");
    const single = await real.create("single-org", file);
    const ids = await seed(single);
    expect(await single.delete(ids["BOT_NO_ORG"]!, { identity: { agentId: "bot" } })).toBe(true);
    const before = await contents(single);
    const bytes = real.name === "file" ? await readFile(file) : undefined;
    (single as unknown as { close?: () => void }).close?.();

    const multi = await real.create("multi-tenant", file);
    expect(tenancyOf(multi)).toBe("multi-tenant");
    // Opening in the other mode reads the same records and writes nothing.
    expect(await contents(multi)).toEqual(before);
    if (bytes !== undefined) expect(await readFile(file)).toEqual(bytes);
    // ada with no org is refused, known id or not; with an org she owns her acme note only.
    for (const id of [ids["ADA_NO_ORG"]!, ids["ADA_ACME"]!, "mem_does_not_exist"]) {
      await expect(multi.delete(id, { identity: { ownerId: "ada" } })).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
    }
    expect(await multi.delete(ids["ADA_NO_ORG"]!, { identity: { ownerId: "ada", orgId: "acme" } })).toBe(false);
    expect(await contents(multi)).toEqual(before);
    expect(await multi.delete(ids["ADA_ACME"]!, { identity: { ownerId: "ada", orgId: "acme" } })).toBe(true);
    // The record that names no org is the administrator's now. In multi-tenant the administrator says so (ruling on calls with
    // no identity): allTenants: true with an actor, which the file store's log records and the SQLite driver, with none, refuses.
    await expect(multi.delete(ids["ADA_NO_ORG"]!)).rejects.toMatchObject({ code: "MEMORY_IDENTITY_REQUIRED" });
    const administrator = multi.delete(ids["ADA_NO_ORG"]!, { allTenants: true, actor: { userId: "dpo@platform" } });
    if (real.name === "file") expect(await administrator).toBe(true);
    else await expect(administrator).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
    const gone = real.name === "file" ? ["ADA-ACME user note", "ADA-NO-ORG user note"] : ["ADA-ACME user note"];
    expect(await contents(multi)).toEqual(before.filter((content) => !gone.includes(content)));
    (multi as unknown as { close?: () => void }).close?.();

    // And back: single-org again, ada with no org owns no record that names an org.
    const again = await real.create("single-org", file);
    expect(await again.delete(ids["ADA_GLOBEX"]!, { identity: { ownerId: "ada" } })).toBe(false);
    expect(await contents(again)).toContain("ADA-GLOBEX user note");
    (again as unknown as { close?: () => void }).close?.();
  });
});

/**
 * `put` refuses an `org` record whose `orgId` is `""` or not a string, but `restoreSnapshot` takes
 * one, as another writer of the store's data could leave it (now only as an administrator's audited re-home, and never one
 * whose `orgId` is not a string). Such a record names no organization, so in a multi-tenant
 * store it is no identity's own, whatever its scope: `{ orgId: 5 }` keeps it on the store, through the tenant view (delete
 * and redaction) and through the helpers a driver calls, and `{ orgId: "" }`, which names no id, is refused there.
 * They used to delete it, with an ordinary `record.delete` entry, because an `org` record's
 * binding id is its org and `""` and `5` are present on both sides.
 */
type SnapshotStore = MemoryStore & {
  exportSnapshot(): Promise<MemorySnapshotBundle>;
  restoreSnapshot(bundle: MemorySnapshotBundle): Promise<unknown>;
  redactMemoryOperations?(id: string): Promise<number>;
};
describe.each(REAL.filter((real) => !KEEPS_NO_LOG.has(real.name)))("multi-tenant on the $name store: an org record naming no organization", (real) => {
  it.each(["", 5] as const)("a restored org record whose orgId is %j is no identity's own, an identity naming the same orgId included", async (orgId) => {
    const store = (await real.create("multi-tenant")) as SnapshotStore;
    const odd = { ...base, scope: "org" as const, orgId: orgId as unknown as string, content: "ORG-NONE org note" };
    // A multi-tenant store refuses it before the binding check: it names no organization (MemoryScopeError).
    await expect(store.put(odd), "put refuses it").rejects.toMatchObject({ code: "MEMORY_SCOPE", operation: "put" });
    await store.put({ ...odd, orgId: "acme" });
    const exported = JSON.parse(JSON.stringify(await store.exportSnapshot())) as MemorySnapshotBundle;
    const records = exported.records.map((record) => ({ ...record, orgId }) as unknown as MemoryRecord);
    const bundle = { ...exported, records, fingerprint: memorySnapshotBundleFingerprint({ ...exported, records }) };
    const identity = { orgId } as unknown as MemoryScopeIdentity;
    if (typeof orgId !== "string") {
      // restoreSnapshot refuses a record whose orgId is not a string, so this store never holds one. A driver's own
      // data could still hand the gate and a driver's check such a record, and there it stays no identity's own.
      await expect(store.restoreSnapshot(bundle, { allowOrgRehome: true, actor: { userId: "dpo@platform" } }), "restoreSnapshot refuses it").rejects.toThrow(TypeError);
      const [kept] = await store.list(undefined, { allTenants: true });
      expect(kept?.orgId, "nothing was restored").toBe("acme");
      const odd5 = { ...kept!, orgId } as unknown as MemoryRecord;
      expect(memoryCallerMayDelete(odd5, { identity }, "multi-tenant"), "the gate").toBe(false);
      expect(await memoryCallerMayDeleteId(odd5.id, { identity }, async () => [odd5], "multi-tenant"), "a driver's check").toBe(false);
      return;
    }
    // Moving the store's acme record to orgId "" is an administrator's re-home, with an actor on the log.
    await store.restoreSnapshot(bundle, { allowOrgRehome: true, actor: { userId: "dpo@platform" } });
    const [record] = await store.list(undefined, { allTenants: true });
    expect(record?.orgId, "restoreSnapshot took it").toBe(orgId);
    const id = record!.id;
    const view = createTenantScopedMemoryStore(store, identity) as SnapshotStore;
    if (orgId === "") {
      // `{ orgId: "" }` names no id: refused before the store is read, as the gate, a driver's check, the store and the view.
      const refused = { code: "MEMORY_IDENTITY_REQUIRED", operation: "delete" };
      await expect((async () => memoryCallerMayDelete(record, { identity }, "multi-tenant"))(), "the gate").rejects.toMatchObject(refused);
      await expect(memoryCallerMayDeleteId(id, { identity }, async () => [record!], "multi-tenant"), "a driver's check").rejects.toMatchObject(refused);
      await expect(store.delete(id, { identity }), "the store").rejects.toMatchObject(refused);
      await expect(view.delete(id), "the view").rejects.toMatchObject(refused);
      if (store.redactMemoryOperations !== undefined) await expect(view.redactMemoryOperations!(id), "the view's redaction").rejects.toMatchObject(refused);
    } else {
      expect(memoryCallerMayDelete(record, { identity }, "multi-tenant"), "the gate").toBe(false);
      expect(await memoryCallerMayDeleteId(id, { identity }, async () => [record!], "multi-tenant"), "a driver's check").toBe(false);
      expect(await store.delete(id, { identity }), "the store").toBe(false);
      expect(await view.delete(id), "the view").toBe(false);
      if (store.redactMemoryOperations !== undefined) expect(await view.redactMemoryOperations!(id), "the view's redaction").toBe(0);
    }
    expect(await store.delete(id, { identity: { orgId: "acme" } }), "another org").toBe(false);
    expect(await store.list(undefined, { allTenants: true }), "nothing moved").toHaveLength(1);
    // The administrator's call: in multi-tenant it says so (ruling on calls with no identity), and the log records the actor.
    await expect(store.delete(id), "no identity").rejects.toMatchObject({ code: "MEMORY_IDENTITY_REQUIRED" });
    expect(await store.delete(id, { allTenants: true, actor: { userId: "dpo@platform" } }), "the administrator's call").toBe(true);
  });
});

describe("the conformance kit runs the store and its reference in one tenancy", () => {
  const EMBEDDER = createForgeEmbedder(32);
  const inMemory = (override?: MemoryTenancy) => ({
    name: `in-memory${override ? ` (always ${override})` : ""}`,
    legs: "none" as const,
    async create(legs: MemoryStoreEmbeddingOptions, bundle: Parameters<typeof seedMemoryStoreExact>[1]) {
      const store = new InMemoryMemoryStore({ ...legs, ...(override ? { tenancy: override } : {}) });
      await seedMemoryStoreExact(store, bundle);
      return store;
    }
  });
  const sqliteVector = {
    name: "sqlite-vector",
    legs: "options" as const,
    async create(legs: MemoryStoreEmbeddingOptions, bundle: Parameters<typeof seedMemoryStoreExact>[1]) {
      const store = await SqliteVectorMemoryStore.open(path.join(await scratchDir(), "kit.db"), legs);
      await seedMemoryStoreExact(store, bundle);
      await store.indexVectors();
      return store;
    }
  };
  const identityArms = (report: Awaited<ReturnType<typeof runMemoryStoreConformance>>) =>
    report.arms.filter((arm) => arm.arm.startsWith("identity")).map((arm) => [arm.arm, arm.ok]);

  it.each(TENANCIES)("%s: the in-memory store and the SQLite-vector driver pass every identity arm", async (tenancy) => {
    for (const subject of [inMemory(), sqliteVector]) {
      const report = await runMemoryStoreConformance(subject, { embedder: EMBEDDER, tenancy });
      expect(identityArms(report), `${subject.name} ${tenancy}`).toEqual([
        ["identity-alive-list", true],
        ["identity-alive-delete", true],
        ["identity-list", true],
        ["identity-delete", true]
      ]);
      expect(report.verdict, `${subject.name} ${tenancy}: ${report.reasons.join("; ")}`).not.toBe("FAIL");
    }
  });

  it("a store that ignores the tenancy it is given fails in the other mode: its identity arms, or the run stops on its refusal", async () => {
    // A multi-tenant run of a store kept single-org: it answers the two empty callers the reference refuses, and
    // takes the deletes of callers that name no org.
    const single = await runMemoryStoreConformance(inMemory("single-org"), { embedder: EMBEDDER, tenancy: "multi-tenant" });
    expect(single.verdict).toBe("FAIL");
    expect(single.reasons).toEqual(["arm identity-list expected identical and observed different", "arm identity-delete expected identical and observed different"]);
    // A single-org run of a store kept multi-tenant: the kit's single-org searches name an agent and no organization, so
    // the store refuses the first one, and the run stops with that error.
    await expect(runMemoryStoreConformance(inMemory("multi-tenant"), { embedder: EMBEDDER, tenancy: "single-org" })).rejects.toMatchObject({ code: "MEMORY_SCOPE", operation: "search" });
  });
});
