/**
 * A `multi-tenant` store's `put`:
 *
 * - A `put` whose record names no `orgId` (absent, `null`, `""` or not a string), in any scope, `global` included, throws
 *   `MemoryScopeError` (`code: "MEMORY_SCOPE"`, `operation: "put"`) before the store writes, on every store the tenant gate
 *   covers (in-memory, file, SQLite-vector, every backend driver built by its constructor, OpenSearch through its
 *   Elasticsearch store) and through a `multi-tenant` tenant view. In a store organizations share such a record would be no
 *   tenant's own; the platform administrator writes one on a `single-org` handle to the same data, or restores it.
 * - The record is read once (`memoryCallerRecord` checks a copy, and the store writes that copy).
 * - `"single-org"` writes such a record as before.
 * - One error code: `MemoryDeleteScopeError` is `MemoryScopeError` under its first name, with the same code, so a caller
 *   catching either catches the `put` refusal too.
 *
 * Red at 060874e12 (the commit before this ruling): every `multi-tenant` put of a record naming no `orgId` was written.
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
  MemoryDeleteScopeError,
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
  const dir = await mkdtemp(path.join(tmpdir(), "omega-put-tenancy-"));
  dirs.push(dir);
  return dir;
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const base = { tags: ["put-tenancy"], importance: 0.5 };
const TENANCIES: readonly MemoryTenancy[] = ["single-org", "multi-tenant"];
const NO_LEGS = { embedder: null, lexical: null } as const;
const putRefusal = { name: "MemoryScopeError", code: "MEMORY_SCOPE", operation: "put" };

/** A record of each scope with its binding ids, so only the organization is in question. */
const IN_SCOPE: ReadonlyArray<readonly [string, RecordInput]> = [
  ["global", { ...base, scope: "global", content: "a global note" }],
  ["org", { ...base, scope: "org", orgId: "acme", content: "an org note" }],
  ["workspace", { ...base, scope: "workspace", workspaceId: "ws", content: "a workspace note" }],
  ["agent", { ...base, scope: "agent", agentId: "bot", content: "an agent note" }],
  ["user", { ...base, scope: "user", ownerId: "ada", content: "a user note" }],
  ["session", { ...base, scope: "session", sessionId: "s1", ownerId: "ada", content: "a session note" }]
];
/** The ways a record names no organization. A boxed `String` and a number are not organizations either. */
const NO_ORG: ReadonlyArray<readonly [string, (input: RecordInput) => RecordInput]> = [
  ["orgId absent", ({ orgId: _orgId, ...rest }) => rest as RecordInput],
  ["orgId null", (input) => ({ ...input, orgId: null }) as unknown as RecordInput],
  ['orgId ""', (input) => ({ ...input, orgId: "" })],
  ["orgId 5", (input) => ({ ...input, orgId: 5 }) as unknown as RecordInput],
  ['orgId new String("acme")', (input) => ({ ...input, orgId: new String("acme") }) as unknown as RecordInput]
];
const named = (input: RecordInput): RecordInput => ({ ...input, orgId: "acme" });

async function caught(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("the error: one code, MEMORY_SCOPE, under both names", () => {
  it("a put refusal is a MemoryScopeError and a MemoryDeleteScopeError, whose name is MemoryScopeError and code MEMORY_SCOPE", async () => {
    expect(MemoryDeleteScopeError).toBe(MemoryScopeError);
    const error = await caught(() => new InMemoryMemoryStore({ ...NO_LEGS, tenancy: "multi-tenant" }).put(IN_SCOPE[4]![1]));
    expect(error).toBeInstanceOf(MemoryScopeError);
    expect(error).toBeInstanceOf(MemoryDeleteScopeError);
    expect(error).toMatchObject(putRefusal);
    expect((error as Error).message).toMatch(/names no orgId/);
    // No second code: a MemoryDeleteScopeError made under the old name carries MEMORY_SCOPE too.
    expect(new MemoryDeleteScopeError("x", "put")).toMatchObject(putRefusal);
  });
});

describe("memoryCallerRecord, the helper every store's put calls first", () => {
  const helper = (memory as unknown as { memoryCallerRecord?: <R extends object>(record: R, tenancy?: MemoryTenancy) => R }).memoryCallerRecord;
  it("is exported", () => {
    expect(helper).toBeTypeOf("function");
  });
  it("single-org (left out or given): an equal copy, whatever primitive orgId it names; a boxed orgId is the boundary's TypeError (S4c repair: at c32ced013 the record itself)", () => {
    for (const [, input] of IN_SCOPE) {
      for (const [label, strip] of NO_ORG) {
        const record = strip(input);
        for (const tenancy of [undefined, "single-org"] as const) {
          if (label.includes("new String")) {
            expect(() => helper!(record, tenancy), label).toThrow(/^A memory put compares this record's orgId as a string; it was given an object\.$/);
            continue;
          }
          const copy = helper!(record, tenancy);
          expect(copy, label).not.toBe(record);
          expect(copy, label).toEqual(record);
        }
      }
    }
  });
  it("multi-tenant: refuses a record naming no organization, in every scope; a record naming one comes back as a copy", () => {
    for (const [scope, input] of IN_SCOPE) {
      for (const [label, strip] of NO_ORG) {
        let error: unknown;
        try {
          helper!(strip(input), "multi-tenant");
        } catch (thrown) {
          error = thrown;
        }
        expect(error, `${scope} ${label}`).toMatchObject(putRefusal);
        expect((error as Error).message, `${scope} ${label}`).toContain(`"${scope}" record`);
      }
      const record = named(input);
      // Ruling 58(a): a global record is refused even naming its orgId (memory-put-global-tenancy.test.ts).
      if (scope === "global") {
        expect(() => helper!(record, "multi-tenant"), scope).toThrow(MemoryScopeError);
        continue;
      }
      const copy = helper!(record, "multi-tenant");
      expect(copy).not.toBe(record);
      expect(copy).toEqual(record);
    }
  });
  it("multi-tenant: reads the orgId once, so a getter cannot pass the check and write another value", () => {
    let reads = 0;
    const flips = { ...base, scope: "user", ownerId: "ada", content: "a flipping note", get orgId() {
      reads += 1;
      return reads === 1 ? "acme" : undefined;
    } } as unknown as RecordInput;
    const copy = helper!(flips, "multi-tenant");
    expect(copy.orgId).toBe("acme");
    expect(copy.orgId).toBe("acme");
    expect(reads).toBe(1);
    let late = 0;
    const lateOrg = { ...base, scope: "user", ownerId: "ada", content: "a late note", get orgId() {
      late += 1;
      return late === 1 ? undefined : "acme";
    } } as unknown as RecordInput;
    expect(() => helper!(lateOrg, "multi-tenant")).toThrow(MemoryScopeError);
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
    name: "file",
    async create(tenancy) {
      const file = path.join(await scratchDir(), "memory.json");
      const store = new FileMemoryStore(file, { ...NO_LEGS, tenancy });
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
  it("multi-tenant: a put of a record naming no orgId throws MemoryScopeError and writes nothing, in every scope", async () => {
    const { store, written, onDisk } = await real.create("multi-tenant");
    const diskBefore = await onDisk?.();
    for (const [scope, input] of IN_SCOPE) {
      for (const [label, strip] of NO_ORG) {
        expect(await caught(() => store.put(strip(input))), `${scope} ${label}`).toMatchObject(putRefusal);
      }
    }
    expect(await written()).toEqual([]);
    expect(await onDisk?.()).toEqual(diskBefore);
    const operations = (store as unknown as { listOperations?(): Promise<Array<{ kind: string }>> }).listOperations;
    if (operations !== undefined) expect((await operations.call(store)).filter((entry) => entry.kind === "record.put")).toEqual([]);
  });

  it("multi-tenant: a record naming its orgId is written, in every scope but global (refused, ruling 58(a))", async () => {
    const { store, written } = await real.create("multi-tenant");
    for (const [scope, input] of IN_SCOPE) {
      if (scope === "global") {
        expect(await caught(() => store.put(named(input))), scope).toMatchObject(putRefusal);
        continue;
      }
      const saved = await store.put(named(input));
      expect(saved.orgId).toBe("acme");
    }
    expect(await written()).toEqual(IN_SCOPE.filter(([scope]) => scope !== "global").map(([, input]) => input.content).sort());
  });

  it("multi-tenant: a record whose orgId getter flips is written with the value checked", async () => {
    const { store } = await real.create("multi-tenant");
    let reads = 0;
    const saved = await store.put({ ...base, scope: "user", ownerId: "ada", content: "a flipping note", get orgId() {
      reads += 1;
      return reads === 1 ? "acme" : undefined;
    } } as unknown as RecordInput);
    expect(saved.orgId).toBe("acme");
    const [stored] = await store.list(undefined, { allTenants: true });
    expect(stored?.orgId).toBe("acme");
  });

  it("single-org (left out or given): a record naming no orgId is written, as before", async () => {
    for (const tenancy of [undefined, "single-org"] as const) {
      const { store, written } = await real.create(tenancy as MemoryTenancy);
      for (const [, input] of IN_SCOPE.filter(([scope]) => scope !== "org")) await store.put(input);
      expect(await written(), String(tenancy)).toEqual(IN_SCOPE.filter(([scope]) => scope !== "org").map(([, input]) => input.content).sort());
    }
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

describe.each(TENANCIES)("%s: put on every backend driver, for a record naming no orgId", (tenancy) => {
  it.each(DRIVERS)("%s", async (_name, build) => {
    for (const [scope, input] of IN_SCOPE) {
      for (const [label, strip] of NO_ORG) {
        // single-org writes a record whose orgId is absent, as before (an org record still needs its orgId; other values of
        // orgId are put's own record check, not a tenant rule, and are not this test's).
        if (tenancy === "single-org" && (scope === "org" || label !== "orgId absent")) continue;
        const { store, writes, backend } = driverStore(build, tenancy);
        const answer = await caught(() => store.put(strip(input)));
        if (tenancy === "multi-tenant") {
          expect(answer, `${scope} ${label}`).toMatchObject(putRefusal);
          expect([writes.length, backend.uses.count], `${scope} ${label}: nothing written`).toEqual([0, 0]);
        } else {
          expect(answer, `${scope} ${label}`).toBeUndefined();
          expect(writes.length, `${scope} ${label}: written`).toBe(1);
        }
      }
      const { store, writes } = driverStore(build, tenancy);
      // Ruling 58(a): a multi-tenant global put is refused even naming its orgId (memory-put-global-tenancy.test.ts).
      if (tenancy === "multi-tenant" && scope === "global") {
        expect(await caught(() => store.put(named(input))), `${scope} naming acme`).toMatchObject(putRefusal);
        expect(writes, `${scope} naming acme: nothing written`).toEqual([]);
        continue;
      }
      expect((await store.put(named(input))).orgId, `${scope} naming acme`).toBe("acme");
      expect(writes.map((record) => record.orgId), `${scope} naming acme: written`).toEqual(["acme"]);
    }
  });
});

describe("the tenant view", () => {
  it.each(TENANCIES)("a multi-tenant view over a %s store refuses a record naming no orgId before the store is called", async (storeTenancy) => {
    const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: storeTenancy });
    let calls = 0;
    const original = store.put.bind(store);
    store.put = async (...args: Parameters<MemoryStore["put"]>) => {
      calls += 1;
      return original(...args);
    };
    const view = createTenantScopedMemoryStore(store, { ownerId: "ada", orgId: "acme" }, { tenancy: "multi-tenant" });
    const input: RecordInput = { ...base, scope: "user", ownerId: "ada", content: "ada's note" };
    for (const [label, strip] of NO_ORG) {
      expect(await caught(() => view.put(strip(input))), label).toMatchObject(putRefusal);
    }
    expect(calls).toBe(0);
    expect((await view.put(named(input))).orgId).toBe("acme");
    expect(calls).toBe(1);
  });

  it("a single-org view over a single-org store writes a record naming no orgId, as before", async () => {
    const store = new InMemoryMemoryStore(NO_LEGS);
    const view = createTenantScopedMemoryStore(store, { ownerId: "ada" });
    const saved = await view.put({ ...base, scope: "user", ownerId: "ada", content: "ada's note" });
    expect(saved.orgId).toBeUndefined();
    expect((await store.list()).map((record) => record.content)).toEqual(["ada's note"]);
  });
});
