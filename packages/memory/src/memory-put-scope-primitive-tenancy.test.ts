/**
 * A scope or tenant id that is not a primitive, in a `multi-tenant` store (S4b, ruling 58 repair; the q16 check's H1).
 *
 * `requireMemoryRecordOrganization` compared `scope === "global"`. A boxed `String("global")`, or an object whose `toJSON`
 * returns `"global"`, equals no string, so it passed the check when its `orgId` named an organization, while JSON writes it
 * as `"global"`. At 5d407f756 the CLI's embodiment adapter wrote such a record, and after a reload every organization read it
 * (cli `code-worker-embodiment.test.ts`). The fix is one boundary, `memoryTenantPrimitive`: every scope or tenancy value the
 * gate compares passes it first (a record's scope and five tenant ids on `put`, an identity's or a query's five ids on `list`,
 * `search` and `delete`, the `tenancy` option), and in `multi-tenant` a value that is not a primitive throws `MemoryScopeError`
 * for that call, before the store is read or written; the `tenancy` option throws the `TypeError` it already threw.
 *
 * Here, on every store family the gate covers: the in-memory store, the file store (graph leg on, as the CLI's chat opens it),
 * SQLite-vector, all 28 driver builds with their service counted, and the tenant view over either kind of store. At 5d407f756
 * these stores already refused the scope variants, with their record check's plain `Error`, after the gate; they now refuse
 * with `MemoryScopeError` (`operation: "put"`) before it, and still write nothing. A tenant id that is not a primitive was
 * written at 5d407f756 when it was not the scope's binding id (an `org` record's `ownerId`), and an identity naming its `orgId`
 * as a boxed `String` was not refused. In `"single-org"` the record check refused the scope variants, and a tenant id variant was
 * written; since the S4c repair the same boundary refuses each with its `TypeError` there, before the record check.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import * as refusals from "./stores/memory-tenant-refusals.js";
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
  memoryCallerList,
  memoryCallerQuery,
  memoryCallerRecord,
  resolveMemoryTenancy,
  MemoryScopeError,
  type MemoryRecord,
  type MemoryScopeIdentity,
  type MemoryStore,
  type MemoryStoreEmbeddingOptions,
  type MemoryTenancy
} from "./index.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-put-scope-primitive-"));
  dirs.push(dir);
  return dir;
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const NO_LEGS = { embedder: null, lexical: null } as const;
const refusal = (operation: string) => ({ name: "MemoryScopeError", code: "MEMORY_SCOPE", operation });
const putRefusal = refusal("put");
/** The values that are not the string "global" yet are written as it (boxed, toJSON) or printed as it (toString). */
const NOT_PRIMITIVE: ReadonlyArray<readonly [string, () => unknown]> = [
  ['new String("global")', () => new String("global")],
  ['an object whose toJSON returns "global"', () => ({ toJSON: () => "global" })],
  ['an object whose toString returns "global"', () => ({ toString: () => "global" })]
];
const record = (scope: unknown, orgId?: string): RecordInput =>
  ({ scope, ...(orgId !== undefined ? { orgId } : {}), content: `a handbook line from ${orgId ?? "no org"}: invoices close on Fridays`, tags: ["handbook"], importance: 0.5 }) as unknown as RecordInput;
/** Each scope variant, naming org A (acme) and naming no orgId. */
const SCOPE_PUTS: ReadonlyArray<readonly [string, () => RecordInput]> = NOT_PRIMITIVE.flatMap(([label, make]) => [
  [`scope ${label}, orgId "acme"`, () => record(make(), "acme")] as const,
  [`scope ${label}, no orgId`, () => record(make())] as const
]);
/** A record whose scope is a string but one of its tenant ids is not a primitive (not the scope's binding id: written at 5d407f756). */
const ID_PUTS: ReadonlyArray<readonly [string, () => RecordInput]> = [
  ['an org record whose ownerId is new String("ada")', () => ({ scope: "org", orgId: "acme", ownerId: new String("ada"), content: "acme's note", tags: [], importance: 0.5 }) as unknown as RecordInput],
  ['an org record whose orgId toJSON returns "acme"', () => ({ scope: "org", orgId: { toJSON: () => "acme" }, content: "acme's note", tags: [], importance: 0.5 }) as unknown as RecordInput],
  ['a workspace record whose agentId is new String("bot")', () => ({ scope: "workspace", orgId: "acme", workspaceId: "ws", agentId: new String("bot"), content: "a ws note", tags: [], importance: 0.5 }) as unknown as RecordInput]
];
const ORG_B = { ownerId: "bob", orgId: "globex" } as const;
const ORG_A = { ownerId: "ada", orgId: "acme" } as const;
const orgBQuery = { text: "handbook invoices fridays", scopes: ["global" as const], ...ORG_B, limit: 10 };

async function caught(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("memoryTenantPrimitive, the one boundary every scope or tenancy value passes", () => {
  const boundary = (refusals as unknown as { memoryTenantPrimitive?: (value: unknown, what: string, operation?: string) => unknown }).memoryTenantPrimitive;
  it("gives a primitive back as given, and refuses anything else: MemoryScopeError for a call, a TypeError for an option", () => {
    expect(boundary).toBeTypeOf("function");
    for (const value of ["global", "", undefined, null, 5, true]) expect(boundary!(value, "the scope", "put")).toBe(value);
    for (const [label, make] of NOT_PRIMITIVE) {
      for (const operation of ["put", "list", "search", "delete"]) {
        const error = (() => {
          try {
            boundary!(make(), "the record's scope", operation);
          } catch (thrown) {
            return thrown;
          }
          return undefined;
        })();
        expect(error, `${label} ${operation}`).toBeInstanceOf(MemoryScopeError);
        expect(error, `${label} ${operation}`).toMatchObject(refusal(operation));
        expect((error as Error).message, label).toMatch(/compares the record's scope as a string, and it was given an object/);
      }
      expect(() => boundary!(make(), "a rule"), label).toThrow(TypeError);
      expect(() => boundary!(make(), "a rule"), label).toThrow(/^a rule; it was given an object\.$/);
    }
    expect(() => boundary!(() => "global", "the scope", "put")).toThrow(/it was given a function/);
  });

  it("the tenancy option: a boxed String or an object is a TypeError, as before", () => {
    for (const [, make] of [['new String("multi-tenant")', () => new String("multi-tenant")], ["toJSON", () => ({ toJSON: () => "multi-tenant" })]] as const) {
      expect(() => resolveMemoryTenancy(make())).toThrow(TypeError);
      expect(() => resolveMemoryTenancy(make())).toThrow(/single-org" or "multi-tenant"; it was given an object\.$/);
      expect(() => new InMemoryMemoryStore({ ...NO_LEGS, tenancy: make() as unknown as MemoryTenancy })).toThrow(TypeError);
    }
  });
});

describe("memoryCallerRecord, the one-read check every store's put calls first", () => {
  it("multi-tenant: a scope that is not a primitive string is refused (MemoryScopeError, put) before the org check, naming an org or not", () => {
    for (const [label, make] of SCOPE_PUTS) {
      const error = (() => {
        try {
          memoryCallerRecord(make(), "multi-tenant");
        } catch (thrown) {
          return thrown;
        }
        return undefined;
      })();
      expect(error, label).toMatchObject(putRefusal);
      expect((error as Error).message, label).toMatch(/this record's scope/);
    }
    for (const scope of [undefined, null, 5]) {
      expect(() => memoryCallerRecord(record(scope, "acme"), "multi-tenant"), String(scope)).toThrow(/scope is not a string/);
    }
  });
  it("multi-tenant: a tenant id that is not a primitive is refused (MemoryScopeError, put)", () => {
    for (const [label, make] of ID_PUTS) {
      expect(() => memoryCallerRecord(make(), "multi-tenant"), label).toThrow(MemoryScopeError);
    }
  });
  it("single-org (left out or given): the boundary's TypeError for each variant; an honest record comes back as an equal copy (S4c repair: at c32ced013 the record itself, unchecked)", () => {
    for (const [label, make] of [...SCOPE_PUTS, ...ID_PUTS]) {
      for (const tenancy of [undefined, "single-org"] as const) {
        const error = (() => {
          try {
            memoryCallerRecord(make(), tenancy);
          } catch (thrown) {
            return thrown;
          }
          return undefined;
        })();
        expect(error, `${String(tenancy)} ${label}`).toBeInstanceOf(TypeError);
        expect((error as Error).message, label).toMatch(/^A memory put compares this record's (scope|ownerId|orgId|agentId) as a string; it was given an object\.$/);
      }
    }
    const given = record("global", "acme");
    expect(memoryCallerRecord(given, "single-org")).not.toBe(given);
    expect(memoryCallerRecord(given, "single-org")).toEqual(given);
  });
});

/** A real store; `written()` is what it holds, read as the administrator. */
interface RealStore {
  readonly name: string;
  create(tenancy: MemoryTenancy): Promise<{ readonly store: MemoryStore; written(): Promise<string[]>; onDisk?(): Promise<string> }>;
}
const holds = (store: MemoryStore) => async () => (await store.list(undefined, { allTenants: true })).map((held) => held.content).sort();
const REAL: readonly RealStore[] = [
  {
    name: "in-memory",
    async create(tenancy) {
      const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy });
      return { store, written: holds(store) };
    }
  },
  {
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
  it("multi-tenant: each scope variant, naming org A or none, throws MemoryScopeError (put) and writes nothing; org B reads nothing", async () => {
    const { store, written, onDisk } = await real.create("multi-tenant");
    const diskBefore = await onDisk?.();
    for (const [label, make] of SCOPE_PUTS) {
      expect(await caught(() => store.put(make())), label).toMatchObject(putRefusal);
    }
    for (const [label, make] of ID_PUTS) {
      expect(await caught(() => store.put(make())), label).toMatchObject(putRefusal);
    }
    expect(await written()).toEqual([]);
    expect(await onDisk?.()).toEqual(diskBefore);
    expect(await store.list(undefined, { identity: ORG_B })).toEqual([]);
    expect(await store.search(orgBQuery)).toEqual([]);
  });

  it("single-org: each scope or tenant id variant is the boundary's TypeError before the record check, and nothing is written (S4c repair: at c32ced013 the record check's own Error for a scope, and a tenant id variant was written)", async () => {
    const { store, written, onDisk } = await real.create("single-org");
    const diskBefore = await onDisk?.();
    for (const [label, make] of [...SCOPE_PUTS, ...ID_PUTS]) {
      const error = await caught(() => store.put(make()));
      expect(error, label).toBeInstanceOf(TypeError);
      expect(error, label).not.toBeInstanceOf(MemoryScopeError);
      expect((error as Error).message, label).toMatch(/^A memory put compares this record's (scope|ownerId|orgId|agentId) as a string; it was given an object\.$/);
    }
    expect(await written()).toEqual([]);
    expect(await onDisk?.()).toEqual(diskBefore);
  });
});

describe("list, search and delete: an identity or query id that is not a primitive", () => {
  const identities: ReadonlyArray<readonly [string, MemoryScopeIdentity]> = [
    ['orgId new String("acme") alone', { orgId: new String("acme") } as unknown as MemoryScopeIdentity],
    ['ownerId new String("ada") with orgId "acme"', { ownerId: new String("ada"), orgId: "acme" } as unknown as MemoryScopeIdentity],
    ['orgId whose toJSON returns "acme", with ownerId "ada"', { ownerId: "ada", orgId: { toJSON: () => "acme" } } as unknown as MemoryScopeIdentity]
  ];
  it("multi-tenant: refused with MemoryScopeError (list, search, delete) before the store is read", async () => {
    for (const [label, identity] of identities) {
      await expect(memoryCallerList({ identity }, () => { throw new Error("read"); }, "multi-tenant"), label).rejects.toMatchObject(refusal("list"));
      expect(() => memoryCallerQuery({ text: "x", scopes: ["user"], ...identity }, "multi-tenant"), label).toThrow(MemoryScopeError);
    }
    const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: "multi-tenant" });
    const acme = await store.put({ scope: "org", orgId: "acme", content: "acme's note", tags: [], importance: 0.5 });
    for (const [label, identity] of identities) {
      expect(await caught(() => store.list(undefined, { identity })), label).toMatchObject(refusal("list"));
      expect(await caught(() => store.search({ text: "note", scopes: ["org"], ...identity })), label).toMatchObject(refusal("search"));
      expect(await caught(() => store.delete(acme.id, { identity })), label).toMatchObject(refusal("delete"));
    }
    expect((await store.list(undefined, { allTenants: true })).map((held) => held.id)).toEqual([acme.id]);
  });
  it("single-org: the boundary's TypeError before the store is read (S4c item 2; at e8b954dad a boxed orgId matched no record, and an org record bound no ownerId)", async () => {
    const store = new InMemoryMemoryStore(NO_LEGS);
    const acme = await store.put({ scope: "org", orgId: "acme", content: "acme's note", tags: [], importance: 0.5 });
    for (const [label, identity] of identities) {
      expect(await caught(() => store.list("org", { identity })), label).toMatchObject({ name: "TypeError", message: expect.stringMatching(/^A memory list compares the identity's (orgId|ownerId) as a string; it was given an object\.$/) });
    }
    expect((await store.list("org", { identity: { orgId: "acme" } })).map((held) => held.id)).toEqual([acme.id]);
  });
});

describe("the administrator's restore of a bundle record whose scope is new String(\"global\")", () => {
  // At 51d190ac0 the restore wrote it, and its audit named it in globalRecordIds. S4c item 3: the restore now refuses it
  // before it writes, through the one boundary, and its snapshot.restore entry names the refusal
  // (memory-restore-record-primitive.test.ts covers every field and both tenancies).
  it.each(["in-memory", "file"] as const)("multi-tenant %s store: refused (TypeError) before any write, and the entry names it", async (kind) => {
    const source = new InMemoryMemoryStore(NO_LEGS);
    await source.put(record("global"));
    const bundle = await source.exportSnapshot();
    const boxed = { ...bundle, records: bundle.records.map((held) => ({ ...held, scope: new String(held.scope) as unknown as MemoryRecord["scope"] })) };
    const store = kind === "in-memory" ? new InMemoryMemoryStore({ ...NO_LEGS, tenancy: "multi-tenant" }) : new FileMemoryStore(path.join(await scratchDir(), "memory.json"), { ...NO_LEGS, tenancy: "multi-tenant" });
    await expect(store.restoreSnapshot(boxed, { actor: { userId: "platform-admin" }, allowFingerprintMismatch: true })).rejects.toThrow(TypeError);
    expect(await store.list(undefined, { allTenants: true })).toEqual([]);
    const [restore] = (await store.listOperations({ kind: "snapshot.restore" })) as Array<{ metadata?: Record<string, unknown> }>;
    expect(restore?.metadata?.["restoreRefused"]).toMatchObject({ record: 0, field: "scope", given: "an object" });
    expect(restore?.metadata?.["globalRecordIds"]).toBeUndefined();
  });
});

describe("the tenant view", () => {
  it.each(["single-org", "multi-tenant"] as const)("a multi-tenant view for org A over a %s store refuses each variant with MemoryScopeError before the store is called (S4c: the boundary before the view's copy)", async (storeTenancy) => {
    const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: storeTenancy });
    let calls = 0;
    const original = store.put.bind(store);
    store.put = async (...args: Parameters<MemoryStore["put"]>) => {
      calls += 1;
      return original(...args);
    };
    const view = createTenantScopedMemoryStore(store, ORG_A, { tenancy: "multi-tenant" });
    for (const [label, make] of [...SCOPE_PUTS, ...ID_PUTS]) {
      // S4c item 1: the boundary first, as in every store's put; at e8b954dad the view's copy refused an object with a method
      // (toJSON, toString) with its TypeError before the boundary saw it.
      expect(await caught(() => view.put(make())), label).toMatchObject(putRefusal);
    }
    expect(calls).toBe(0);
    expect(await createTenantScopedMemoryStore(store, ORG_B, { tenancy: "multi-tenant" }).search(orgBQuery)).toEqual([]);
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
  const writes: unknown[] = [];
  const writer = (store as unknown as { inner?: Record<string, unknown> }).inner ?? (store as unknown as Record<string, unknown>);
  if (store instanceof PgVectorMemoryStore) {
    writer["client"] = {
      query: async (sql: string, payload: unknown) => {
        if (!sql.includes("INSERT INTO")) throw new Error(`unexpected query ${sql}`);
        writes.push(payload);
        return [];
      }
    };
  } else {
    writer["putExact"] = async (written: MemoryRecord) => {
      writes.push(written);
      return written;
    };
  }
  return { store, writes, backend };
}

describe.each(["multi-tenant", "single-org"] as const)("%s: put of each scope variant on every backend driver", (tenancy) => {
  it.each(DRIVERS)("%s", async (_name, build) => {
    for (const [label, makeRecord] of [...SCOPE_PUTS, ...ID_PUTS]) {
      const { store, writes, backend } = driverStore(build, tenancy);
      const answer = await caught(() => store.put(makeRecord()));
      if (tenancy === "multi-tenant") {
        expect(answer, label).toMatchObject(putRefusal);
      } else {
        // S4c repair: the boundary's TypeError, before the record check (at c32ced013 its own Error, and a tenant id variant was written).
        expect(answer, label).toBeInstanceOf(TypeError);
        expect(answer, label).not.toBeInstanceOf(MemoryScopeError);
        expect((answer as Error).message, label).toMatch(/^A memory put compares this record's (scope|ownerId|orgId|agentId) as a string; it was given an object\.$/);
      }
      expect([writes.length, backend.uses.count], `${label}: nothing written, the service never reached`).toEqual([0, 0]);
    }
  });
});
