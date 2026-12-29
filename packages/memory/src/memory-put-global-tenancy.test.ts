/**
 * A `multi-tenant` store's `put` of a `global` record (S4b, ruling 58(a) of the release-line lead, 2026-10-22, on the owner's
 * delegation; S4b open question 16):
 *
 * - In `"multi-tenant"`, a `put` whose record's scope is `global` throws `MemoryScopeError` (`code: "MEMORY_SCOPE"`,
 *   `operation: "put"`) before the store writes, whether or not the record names an `orgId`, on every store the tenant gate
 *   covers and through the tenant view, by the same checked one-read copy (`memoryCallerRecord`) as the refusal of a record
 *   naming no `orgId`. A `global` record is read by every organization, so one tenant's `put` must not publish to all of
 *   them: org A's `global` put naming org A is refused, and org B never reads it.
 * - `"single-org"` writes a `global` record as before.
 * - The administrator path still writes one: `restoreSnapshot`, a portable import (`importPortableState`) and a driver's
 *   `putExact`. A store with an operation log audits it in `"multi-tenant"`: the `snapshot.restore` entry names the
 *   `global` records restored (`metadata.globalRecordIds`); a portable import already writes one `record.put` entry per
 *   record, with its `portableImport` provenance.
 *
 * Red at 4bc7bd963 (the commit before this ruling): a `multi-tenant` `put` of a `global` record naming an `orgId` was
 * written, and read by every organization; the restore entry named no `global` record.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
  createTenantScopedMemoryStore,
  exportPortableMemoryBundleFromStore,
  importPortableMemoryBundle,
  MemoryScopeError,
  type MemoryRecord,
  type MemoryStore,
  type MemoryStoreEmbeddingOptions,
  type MemoryTenancy
} from "./index.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-put-global-"));
  dirs.push(dir);
  return dir;
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const NO_LEGS = { embedder: null, lexical: null } as const;
const putRefusal = { name: "MemoryScopeError", code: "MEMORY_SCOPE", operation: "put" };
const handbook = (orgId?: string): RecordInput => ({
  scope: "global",
  ...(orgId !== undefined ? { orgId } : {}),
  content: `shared handbook from ${orgId ?? "no organization"}: invoices close on Fridays`,
  tags: ["handbook"],
  importance: 0.5
});
/** The two `global` puts the ruling refuses in multi-tenant: one naming the writing organization, one naming none. */
const GLOBAL_PUTS: ReadonlyArray<readonly [string, RecordInput]> = [
  ["a global record naming org A (acme)", handbook("acme")],
  ["a global record naming no orgId", handbook()]
];
const ORG_B = { ownerId: "bob", orgId: "globex" } as const;
const orgBQuery = { text: "shared handbook invoices", scopes: ["global" as const], ...ORG_B, limit: 10 };
const ORG_A = { ownerId: "ada", orgId: "acme" } as const;

async function caught(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("memoryCallerRecord, the one-read check every store's put calls first", () => {
  const helper = (memory as unknown as { memoryCallerRecord: <R extends object>(record: R, tenancy?: MemoryTenancy) => R }).memoryCallerRecord;
  it("multi-tenant: a global record is refused whether or not it names an orgId; the message names the scope and the administrator path", () => {
    for (const [label, record] of GLOBAL_PUTS) {
      let error: unknown;
      try {
        helper(record, "multi-tenant");
      } catch (thrown) {
        error = thrown;
      }
      expect(error, label).toBeInstanceOf(MemoryScopeError);
      expect(error, label).toMatchObject(putRefusal);
      expect((error as Error).message, label).toContain(`"global" record`);
      expect((error as Error).message, label).toMatch(/every organization/);
      expect((error as Error).message, label).toMatch(/restoreSnapshot/);
    }
  });
  it("single-org (left out or given): a global record comes back as an equal copy (S4c repair: at c32ced013 the record itself)", () => {
    for (const [, record] of GLOBAL_PUTS) {
      expect(helper(record)).not.toBe(record);
      expect(helper(record)).toEqual(record);
      expect(helper(record, "single-org")).toEqual(record);
    }
  });
  it("multi-tenant: the scope is read once, so a getter cannot pass the check as user and be written as global", () => {
    let reads = 0;
    const flips = { orgId: "acme", ownerId: "ada", content: "a flipping note", tags: [], importance: 0.5, get scope() {
      reads += 1;
      return reads === 1 ? "user" : "global";
    } } as unknown as RecordInput;
    const copy = helper(flips, "multi-tenant");
    expect([copy.scope, copy.scope, reads]).toEqual(["user", "user", 1]);
    let late = 0;
    const lateGlobal = { orgId: "acme", content: "a late note", tags: [], importance: 0.5, get scope() {
      late += 1;
      return late === 1 ? "global" : "user";
    } } as unknown as RecordInput;
    expect(() => helper(lateGlobal, "multi-tenant")).toThrow(MemoryScopeError);
  });
});

/** A real store; `written()` is what it holds, read as the administrator. */
interface RealStore {
  readonly name: string;
  create(tenancy: MemoryTenancy): Promise<{ readonly store: MemoryStore; written(): Promise<string[]>; onDisk?(): Promise<string> }>;
}
const holds = (store: MemoryStore) => async () => (await store.list(undefined, { allTenants: true })).map((record) => record.content).sort();
const REAL: readonly RealStore[] = [
  {
    name: "in-memory",
    async create(tenancy) {
      const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy });
      return { store, written: holds(store) };
    }
  },
  {
    // As the CLI's chat opens its store (`{ graph: true }`): the file store with its graph leg.
    name: "file (graph leg on, as the CLI's chat opens it)",
    async create(tenancy) {
      const file = path.join(await scratchDir(), "memory.json");
      const store = new FileMemoryStore(file, { graph: true, embedder: null, tenancy });
      return { store, written: holds(store), onDisk: async () => readFile(file, "utf8").catch(() => "(no file)") };
    }
  },
  {
    name: "sqlite-vector",
    async create(tenancy) {
      const store = await SqliteVectorMemoryStore.open(path.join(await scratchDir(), "memory.db"), { ...NO_LEGS, tenancy });
      return { store, written: holds(store) };
    }
  },
  {
    name: "trajectdb",
    async create(tenancy) {
      const store = await TrajectDbMemoryStore.open(path.join(await scratchDir(), "memory.tedge"), { ...NO_LEGS, tenancy });
      return { store, written: holds(store) };
    }
  }
];

describe.each(REAL)("the $name store", (real) => {
  it("multi-tenant: org A's global put naming org A, and one naming no org, throw MemoryScopeError and write nothing; org B reads nothing", async () => {
    const { store, written, onDisk } = await real.create("multi-tenant");
    const diskBefore = await onDisk?.();
    for (const [label, record] of GLOBAL_PUTS) {
      expect(await caught(() => store.put(record)), label).toMatchObject(putRefusal);
    }
    expect(await written()).toEqual([]);
    expect(await onDisk?.()).toEqual(diskBefore);
    const operations = (store as unknown as { listOperations?(): Promise<Array<{ kind: string }>> }).listOperations;
    if (operations !== undefined) expect((await operations.call(store)).filter((entry) => entry.kind === "record.put")).toEqual([]);
    // Org B never reads it: not by list, not by search.
    expect(await store.list(undefined, { identity: ORG_B })).toEqual([]);
    expect(await store.list("global", { identity: ORG_B })).toEqual([]);
    expect(await store.search(orgBQuery)).toEqual([]);
    // Org A's own record in its own scope is still written.
    expect((await store.put({ scope: "org", orgId: "acme", content: "acme's own note", tags: [], importance: 0.5 })).orgId).toBe("acme");
  });

  it("single-org (left out or given): a global record is written, as before, and every reader sees it", async () => {
    for (const tenancy of [undefined, "single-org"] as const) {
      const { store, written } = await real.create(tenancy as MemoryTenancy);
      for (const [, record] of GLOBAL_PUTS) await store.put(record);
      expect(await written(), String(tenancy)).toEqual(GLOBAL_PUTS.map(([, record]) => record.content).sort());
      expect((await store.search(orgBQuery)).map((hit) => hit.record.content).sort(), String(tenancy)).toEqual(GLOBAL_PUTS.map(([, record]) => record.content).sort());
    }
  });
});

/** A single-org source holding the two global records, exported as a snapshot bundle (the administrator's copy). */
async function globalSnapshot() {
  const source = new InMemoryMemoryStore(NO_LEGS);
  for (const [, record] of GLOBAL_PUTS) await source.put(record);
  await source.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "ada's note in acme", tags: [], importance: 0.5 });
  const bundle = await source.exportSnapshot();
  const globalIds = bundle.records.filter((record) => record.scope === "global").map((record) => record.id).sort();
  return { source, bundle, globalIds };
}

type Logged = { kind: string; memoryId?: string; actorUserId?: string; metadata?: Record<string, unknown> };
const RESTORERS: ReadonlyArray<readonly [string, (tenancy: MemoryTenancy) => Promise<InMemoryMemoryStore | FileMemoryStore>]> = [
  ["in-memory", async (tenancy) => new InMemoryMemoryStore({ ...NO_LEGS, tenancy })],
  ["file", async (tenancy) => new FileMemoryStore(path.join(await scratchDir(), "memory.json"), { ...NO_LEGS, tenancy })]
];

describe.each(RESTORERS)("the administrator path on the %s store", (_name, open) => {
  it("multi-tenant: restoreSnapshot writes the global records, and its snapshot.restore entry names them (the audit)", async () => {
    const { bundle, globalIds } = await globalSnapshot();
    const store = await open("multi-tenant");
    await store.restoreSnapshot(bundle, { actor: { userId: "platform-admin" }, metadata: { ticket: "OPS-1" } });
    const held = await store.list("global", { allTenants: true });
    expect(held.map((record) => record.id).sort()).toEqual(globalIds);
    const [restore] = ((await store.listOperations({ kind: "snapshot.restore" })) as Logged[]);
    expect(restore?.actorUserId).toBe("platform-admin");
    expect(restore?.metadata).toMatchObject({ ticket: "OPS-1" });
    expect([...((restore?.metadata?.["globalRecordIds"] as string[] | undefined) ?? [])].sort()).toEqual(globalIds);
    // Restored global records are read by every organization, as the administrator meant.
    expect((await store.search(orgBQuery)).map((hit) => hit.record.id).sort()).toEqual(globalIds);
  });

  it("multi-tenant: a restore with no global record and no metadata writes its entry as before (no globalRecordIds)", async () => {
    const source = new InMemoryMemoryStore(NO_LEGS);
    await source.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "ada's note in acme", tags: [], importance: 0.5 });
    const store = await open("multi-tenant");
    await store.restoreSnapshot(await source.exportSnapshot(), { actor: { userId: "platform-admin", metadata: { via: "console" } } });
    const [restore] = ((await store.listOperations({ kind: "snapshot.restore" })) as Logged[]);
    expect(restore?.metadata).toEqual({ via: "console" });
  });

  it("single-org: restoreSnapshot of global records writes its entry as before (no globalRecordIds)", async () => {
    const { bundle } = await globalSnapshot();
    const store = await open("single-org");
    await store.restoreSnapshot(bundle, { actor: { userId: "admin" } });
    const [restore] = ((await store.listOperations({ kind: "snapshot.restore" })) as Logged[]);
    expect(restore?.metadata).toBeUndefined();
    expect((await store.list("global")).length).toBe(2);
  });

  it("multi-tenant: a portable import (importPortableState) writes the global records, each with its record.put entry and portableImport provenance", async () => {
    const { source, globalIds } = await globalSnapshot();
    const exported = await exportPortableMemoryBundleFromStore(source, { exporterId: "platform-admin" });
    const store = await open("multi-tenant");
    const result = await importPortableMemoryBundle(exported, store, { preserveIds: true });
    expect(result.refused).toBe(false);
    expect((await store.list("global", { allTenants: true })).map((record) => record.id).sort()).toEqual(globalIds);
    for (const id of globalIds) {
      const puts = ((await store.listOperations({ memoryId: id, kind: "record.put" })) as Logged[]).filter((entry) => entry.metadata?.["portableImport"] !== undefined);
      expect(puts, id).toHaveLength(1);
      expect(puts[0]?.metadata?.["portableImport"], id).toMatchObject({ exporterId: "platform-admin", sourceId: id, preservedIds: true });
    }
  });
});

describe("the administrator path on a driver: putExact", () => {
  it("multi-tenant sqlite-vector: putExact writes a global record naming org A; put of the same record is refused", async () => {
    const store = await SqliteVectorMemoryStore.open(path.join(await scratchDir(), "memory.db"), { ...NO_LEGS, tenancy: "multi-tenant" });
    const now = new Date().toISOString();
    const record: MemoryRecord = { ...handbook("acme"), id: "mem_admin_global", createdAt: now, updatedAt: now };
    expect(await caught(() => store.put(handbook("acme")))).toMatchObject(putRefusal);
    await store.putExact(record);
    expect((await store.list("global", { allTenants: true })).map((held) => held.id)).toEqual(["mem_admin_global"]);
  });
});

describe("the tenant view", () => {
  it.each(["single-org", "multi-tenant"] as const)("a multi-tenant view for org A over a %s store refuses a global record, naming org A or none, before the store is called", async (storeTenancy) => {
    const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: storeTenancy });
    let calls = 0;
    const original = store.put.bind(store);
    store.put = async (...args: Parameters<MemoryStore["put"]>) => {
      calls += 1;
      return original(...args);
    };
    const view = createTenantScopedMemoryStore(store, ORG_A, { tenancy: "multi-tenant" });
    for (const [label, record] of GLOBAL_PUTS) {
      expect(await caught(() => view.put(record)), label).toMatchObject(putRefusal);
    }
    expect(calls).toBe(0);
    const orgBView = createTenantScopedMemoryStore(store, ORG_B, { tenancy: "multi-tenant" });
    expect(await orgBView.list("global")).toEqual([]);
    expect(await orgBView.search(orgBQuery)).toEqual([]);
    expect((await view.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "ada's note", tags: [], importance: 0.5 })).orgId).toBe("acme");
    expect(calls).toBe(1);
  });

  it("a single-org view over a single-org store writes a global record, as before", async () => {
    const store = new InMemoryMemoryStore(NO_LEGS);
    const view = createTenantScopedMemoryStore(store, ORG_A);
    expect((await view.put(handbook("acme"))).scope).toBe("global");
    expect((await store.list()).map((record) => record.scope)).toEqual(["global"]);
  });
});

/** A driver's service: any use is counted and throws, so a put that reaches it is seen. */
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

/** A driver built by its constructor, its write recorded: `putExact` (OpenSearch's inner store's), or pgvector's upsert. */
function driverStore(build: Build, tenancy: MemoryTenancy) {
  const backend = service();
  const store = build({ ...NO_LEGS, tenancy }, backend);
  const writes: MemoryRecord[] = [];
  const writer = (store as unknown as { inner?: Record<string, unknown> }).inner ?? (store as unknown as Record<string, unknown>);
  if (store instanceof PgVectorMemoryStore) {
    writer["client"] = {
      query: async (sql: string, payload: unknown) => {
        if (!sql.includes("INSERT INTO")) throw new Error(`unexpected query ${sql}`);
        writes.push(payload as MemoryRecord);
        return [];
      }
    };
  } else {
    writer["putExact"] = async (record: MemoryRecord) => {
      writes.push(record);
      return record;
    };
  }
  return { store, writes, backend };
}

describe.each(["multi-tenant", "single-org"] as const)("%s: put of a global record on every backend driver", (tenancy) => {
  it.each(DRIVERS)("%s", async (_name, build) => {
    for (const [label, record] of GLOBAL_PUTS) {
      const { store, writes, backend } = driverStore(build, tenancy);
      const answer = await caught(() => store.put(record));
      if (tenancy === "multi-tenant") {
        expect(answer, label).toMatchObject(putRefusal);
        expect([writes.length, backend.uses.count], `${label}: nothing written, the service never reached`).toEqual([0, 0]);
      } else {
        expect(answer, label).toBeUndefined();
        expect(writes.map((written) => written.scope), `${label}: written`).toEqual(["global"]);
      }
    }
  });
});
