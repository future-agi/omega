/**
 * S4c, items 1 and 2 (the release-line lead's follow-up to rulings 58 and 71). The one boundary (`memoryTenantPrimitive`)
 * now also takes what a call filters by, and the tenant view's `put` meets it before its copy check.
 *
 * Item 2: `list(scope)`, a query's `scopes`, and the five ids of an identity or a query (an `allTenants: true` filter, a
 * single-org call) pass the boundary before the store is read, on every store and the view: in a `multi-tenant` store or view
 * a value that is not a primitive throws `MemoryScopeError` for that call, in a `single-org` one the boundary's `TypeError`.
 * At e8b954dad they were not routed: the in-memory and file stores matched nothing, a driver that sends the scope to its
 * service (pgvector) sent the boxed value as the string it stands for, and a single-org boxed id was compared as given.
 *
 * Item 1: a `multi-tenant` view's `put` of a record whose scope (or a tenant id) is an object with `toJSON` or `toString`
 * throws `MemoryScopeError` (`put`), as every store's `put` does, not the `TypeError` its copy gave at e8b954dad. The copy
 * check still runs, after the boundary: a record holding a function, a Proxy or a symbol-keyed property is refused as before.
 *
 * The S4c repair adds: a view whose own identity holds such a value refuses `put` too (it wrote at c32ced013), as its `list`,
 * `search` and `delete` do; a `single-org` view's `put` is the boundary's `TypeError`, as a `single-org` store's; each driver's
 * `putExact` checks its record through the boundary in either tenancy before its service; and a query whose `scopes` is not
 * an array is the query guard's `MemoryQueryValidationError` before the service is read.
 *
 * Store families here: in-memory, file, SQLite-vector, TrajectDB (real files), the 29 driver builds with their service counted, and the
 * tenant view over each. Core's `SqliteMemoryStore` and Vertex: core `memory-filter-scope-primitive-tenancy.test.ts`; the
 * CLI's embodiment adapter: cli `code-worker-embodiment.test.ts`. The other write paths: `memory-write-paths-primitive-tenancy.test.ts`.
 */
import { mkdtemp, rm } from "node:fs/promises";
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
  MemoryQueryValidationError,
  MemoryScopeError,
  MemorySnapshotBundleStore,
  MemoryTenantScopeError,
  createTenantScopedMemoryStore,
  memoryCallerList,
  memoryCallerQuery,
  type MemoryQuery,
  type MemoryRecord,
  type MemoryScope,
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
  const dir = await mkdtemp(path.join(tmpdir(), "omega-filter-scope-primitive-"));
  dirs.push(dir);
  return dir;
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const NO_LEGS = { embedder: null, lexical: null } as const;
const MODES = ["multi-tenant", "single-org"] as const;
const refusal = (operation: string) => ({ name: "MemoryScopeError", code: "MEMORY_SCOPE", operation });
const ADA = { ownerId: "ada", orgId: "acme" } as const;
const BOB = { ownerId: "bob", orgId: "globex" } as const;
const ADMIN = { userId: "platform-admin" } as const;

/** Values that are not the string they stand for: boxed, or an object JSON (toJSON) or a template (toString) writes as it. */
const scopeValues = (scope: string): ReadonlyArray<readonly [string, () => unknown]> => [
  [`new String("${scope}")`, () => new String(scope)],
  [`an object whose toJSON returns "${scope}"`, () => ({ toJSON: () => scope })],
  [`an object whose toString returns "${scope}"`, () => ({ toString: () => scope })]
];
const NOT_PRIMITIVE_SCOPES = scopeValues("user");
const NOT_PRIMITIVE_IDS: ReadonlyArray<readonly [string, () => unknown]> = [
  ['new String("ada")', () => new String("ada")],
  ['an object whose toJSON returns "ada"', () => ({ toJSON: () => "ada" })]
];
const asScope = (value: unknown) => value as MemoryScope;
const withOwner = (value: unknown) => ({ ...ADA, ownerId: value }) as unknown as MemoryScopeIdentity;

async function caught(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}
/** The refusal a call of `operation` gets in `mode`: MemoryScopeError naming it (multi-tenant), else the boundary's TypeError. */
function expectRefused(error: unknown, mode: MemoryTenancy, operation: string, label: string): void {
  if (mode === "multi-tenant") {
    expect(error, label).toBeInstanceOf(MemoryScopeError);
    expect(error, label).toMatchObject(refusal(operation));
  } else {
    expect(error, label).toBeInstanceOf(TypeError);
    expect(error, label).not.toBeInstanceOf(MemoryScopeError);
    expect((error as Error).message, label).toMatch(new RegExp(`^A memory ${operation} compares .+ as a string; it was given an object\\.$`));
  }
}

/** Every filter a call names, each with a value that is not a primitive: `[label, operation, call]`. */
function filterCalls(store: MemoryStore, adaId: string, withLog: boolean): Array<readonly [string, string, () => unknown]> {
  const calls: Array<readonly [string, string, () => unknown]> = [];
  for (const [label, make] of NOT_PRIMITIVE_SCOPES) {
    calls.push([`list(${label}) for ada@acme`, "list", () => store.list(asScope(make()), { identity: ADA })]);
    calls.push([`list(${label}) with allTenants: true`, "list", () => store.list(asScope(make()), { allTenants: true })]);
    calls.push([`search with scopes [${label}] for ada@acme`, "search", () => store.search({ text: "refunds", scopes: [asScope(make())], ...ADA })]);
  }
  for (const [label, make] of NOT_PRIMITIVE_IDS) {
    calls.push([`list with allTenants: true filtering ownerId ${label}`, "list", () => store.list(undefined, { identity: withOwner(make()), allTenants: true })]);
    calls.push([`list for ownerId ${label}`, "list", () => store.list(undefined, { identity: withOwner(make()) })]);
    calls.push([`search for ownerId ${label}`, "search", () => store.search({ text: "refunds", scopes: ["user"], ...withOwner(make()) } as MemoryQuery)]);
    calls.push([`delete for ownerId ${label}`, "delete", () => store.delete(adaId, { identity: withOwner(make()) })]);
    if (withLog) {
      calls.push([`delete with allTenants: true filtering ownerId ${label}`, "delete", () => store.delete(adaId, { identity: withOwner(make()), allTenants: true, actor: ADMIN })]);
    }
  }
  return calls;
}

interface RealStore {
  readonly name: string;
  readonly withLog: boolean;
  create(tenancy: MemoryTenancy): Promise<MemoryStore>;
}
const REAL: readonly RealStore[] = [
  { name: "in-memory", withLog: true, create: async (tenancy) => new InMemoryMemoryStore({ ...NO_LEGS, tenancy }) },
  { name: "file", withLog: true, create: async (tenancy) => new FileMemoryStore(path.join(await scratchDir(), "memory.json"), { ...NO_LEGS, tenancy }) },
  { name: "sqlite-vector", withLog: false, create: async (tenancy) => SqliteVectorMemoryStore.open(path.join(await scratchDir(), "memory.db"), { ...NO_LEGS, tenancy }) },
  { name: "trajectdb", withLog: false, create: async (tenancy) => TrajectDbMemoryStore.open(path.join(await scratchDir(), "memory.tedge"), { ...NO_LEGS, tenancy }) }
];
const note = (who: { readonly ownerId: string; readonly orgId: string }): RecordInput => ({ scope: "user", ...who, content: `${who.ownerId} wants refunds by card`, tags: [], importance: 0.5 });
const contents = (records: readonly MemoryRecord[]) => records.map((record) => record.content).sort();

describe.each(MODES)("%s: a filter that is not a primitive, on every real store and the view over it (item 2)", (mode) => {
  describe.each(REAL)("the $name store", (real) => {
    it("list, search and delete refuse it before the store is read; the same call with strings answers as before", async () => {
      const store = await real.create(mode);
      const ada = await store.put(note(ADA));
      await store.put(note(BOB));
      for (const [label, operation, call] of filterCalls(store, ada.id, real.withLog)) {
        expectRefused(await caught(call), mode, operation, label);
      }
      expect(contents(await store.list(undefined, { allTenants: true })), "nothing deleted").toEqual(["ada wants refunds by card", "bob wants refunds by card"]);
      // The controls: the same filters as strings.
      expect(contents(await store.list("user", { identity: ADA }))).toEqual(["ada wants refunds by card"]);
      expect(contents(await store.list("user", { allTenants: true }))).toEqual(["ada wants refunds by card", "bob wants refunds by card"]);
      expect(contents((await store.search({ text: "refunds", scopes: ["user"], ...ADA })).map((hit) => hit.record))).toEqual(["ada wants refunds by card"]);
    });

    it("the tenant view: list(scope) and a query's scopes are refused before the store is called, and a view whose identity holds one", async () => {
      const store = await real.create(mode);
      await store.put(note(ADA));
      let reads = 0;
      const counted = new Proxy(store, {
        get: (target, key) => {
          const value: unknown = Reflect.get(target, key);
          if ((key === "list" || key === "search") && typeof value === "function") {
            return (...args: unknown[]) => {
              reads += 1;
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return value;
        }
      });
      const view = createTenantScopedMemoryStore(counted, ADA);
      for (const [label, make] of NOT_PRIMITIVE_SCOPES) {
        expectRefused(await caught(() => view.list(asScope(make()))), mode, "list", `view.list(${label})`);
        expectRefused(await caught(() => view.search({ text: "refunds", scopes: [asScope(make())] })), mode, "search", `view.search([${label}])`);
      }
      for (const [label, make] of NOT_PRIMITIVE_IDS) {
        const odd = createTenantScopedMemoryStore(counted, withOwner(make()));
        expectRefused(await caught(() => odd.list("user")), mode, "list", `a view for ownerId ${label}: list`);
        expectRefused(await caught(() => odd.search({ text: "refunds", scopes: ["user"] })), mode, "search", `a view for ownerId ${label}: search`);
      }
      expect(reads, "the store was never called").toBe(0);
      expect(contents(await view.list("user"))).toEqual(["ada wants refunds by card"]);
    });

    it("a view whose own workspaceId, agentId or sessionId is not a primitive refuses put, list, search and delete before the store is called (S4c repair: at c32ced013 its put wrote)", async () => {
      const store = await real.create(mode);
      const ada = await store.put(note(ADA));
      const calls: string[] = [];
      const counted = new Proxy(store, {
        get: (target, key) => {
          const value: unknown = Reflect.get(target, key);
          if (typeof key === "string" && ["put", "list", "search", "delete"].includes(key) && typeof value === "function") {
            return (...args: unknown[]) => {
              calls.push(key);
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return value;
        }
      });
      const odd: ReadonlyArray<readonly [string, () => unknown]> = [
        ["workspaceId", () => new String("ws")],
        ["agentId", () => ({ toJSON: () => "bot" })],
        ["sessionId", () => new String("s1")]
      ];
      for (const [field, value] of odd) {
        const view = createTenantScopedMemoryStore(counted, { ...ADA, [field]: value() } as unknown as MemoryScopeIdentity);
        const cells: ReadonlyArray<readonly [string, () => unknown]> = [
          ["put", () => view.put(note(ADA))],
          ["list", () => view.list("user")],
          ["search", () => view.search({ text: "refunds", scopes: ["user"] })],
          ["delete", () => view.delete(ada.id)]
        ];
        for (const [operation, call] of cells) {
          const error = await caught(call);
          expectRefused(error, mode, operation, `a view whose ${field} is not a primitive: ${operation}`);
          if (mode === "single-org") expect((error as Error).message, `${field} ${operation}`).toMatch(new RegExp(`(identity|query)'s ${field} as a string`));
        }
      }
      expect(calls, "the store was never called").toEqual([]);
      expect(contents(await store.list(undefined, { allTenants: true })), "nothing written or deleted").toEqual(["ada wants refunds by card"]);
    });
  });
});

describe("the read-only snapshot bundle store (no tenancy: single-org) (item 2)", () => {
  it("list(scope), a query's scopes and an identity's ids are refused with the boundary's TypeError; strings answer as before", async () => {
    const source = new InMemoryMemoryStore(NO_LEGS);
    await source.put(note(ADA));
    await source.put(note(BOB));
    const store = new MemorySnapshotBundleStore(await source.exportSnapshot());
    for (const [label, make] of NOT_PRIMITIVE_SCOPES) {
      expectRefused(await caught(() => store.list(asScope(make()), { identity: ADA })), "single-org", "list", `list(${label})`);
      expectRefused(await caught(() => store.search({ text: "refunds", scopes: [asScope(make())], ...ADA })), "single-org", "search", `search([${label}])`);
    }
    for (const [label, make] of NOT_PRIMITIVE_IDS) {
      expectRefused(await caught(() => store.list(undefined, { identity: withOwner(make()) })), "single-org", "list", `list for ownerId ${label}`);
      expectRefused(await caught(() => store.search({ text: "refunds", scopes: ["user"], ...withOwner(make()) } as MemoryQuery)), "single-org", "search", `search for ownerId ${label}`);
    }
    expect(contents(await store.list("user", { identity: ADA }))).toEqual(["ada wants refunds by card"]);
    expect(contents((await store.search({ text: "refunds", scopes: ["user"], ...ADA })).map((hit) => hit.record))).toEqual(["ada wants refunds by card"]);
  });
});

describe("the gate's helpers (item 2)", () => {
  it("memoryCallerList checks the scope it is given before it loads, in both modes", async () => {
    for (const mode of MODES) {
      for (const [label, make] of NOT_PRIMITIVE_SCOPES) {
        let loads = 0;
        const load = () => {
          loads += 1;
          return [];
        };
        const list = memoryCallerList as unknown as (options: unknown, load: () => MemoryRecord[], tenancy: MemoryTenancy, scope: unknown) => Promise<MemoryRecord[]>;
        expectRefused(await caught(() => list({ identity: ADA }, load, mode, make())), mode, "list", `${mode} ${label}`);
        expectRefused(await caught(() => list({ allTenants: true }, load, mode, make())), mode, "list", `${mode} ${label}, allTenants`);
        expect(loads, `${mode} ${label}`).toBe(0);
      }
    }
  });

  it("memoryCallerQuery returns one checked copy in both modes: each scope and id read once, and a scopes list a getter cannot change after the check", () => {
    for (const mode of MODES) {
      let reads = 0;
      const scopes = ["user"] as MemoryScope[];
      const query = {
        text: "refunds",
        ...ADA,
        get scopes() {
          reads += 1;
          return scopes;
        }
      } as unknown as MemoryQuery;
      const checked = memoryCallerQuery(query, mode);
      scopes[0] = asScope(new String("user")); // changing the caller's list after the check changes nothing
      expect(checked === query, mode).toBe(false); // (toBe's failure hint would read the getter again)
      expect(checked.scopes, mode).toEqual(["user"]);
      expect(typeof checked.scopes[0], mode).toBe("string");
      expect(reads, mode).toBe(1);
      for (const [label, make] of NOT_PRIMITIVE_SCOPES) {
        expectRefused(
          (() => {
            try {
              memoryCallerQuery({ text: "x", scopes: ["user", asScope(make())], ...ADA }, mode);
            } catch (error) {
              return error;
            }
            return undefined;
          })(),
          mode,
          "search",
          `${mode} ${label}`
        );
      }
    }
  });
});

describe.each(MODES)("%s: the tenant view's put meets the boundary first, then its copy check (item 1)", (mode) => {
  // The variants item 1 names: a scope (or an orgId) that is an object with toJSON or toString. A boxed String was already
  // MemoryScopeError at e8b954dad (it survives the copy), and stays so.
  const RECORDS: ReadonlyArray<readonly [string, () => RecordInput]> = [
    ...scopeValues("global").map(([label, make]) => [`scope ${label}, orgId "acme"`, () => ({ ...note(ADA), scope: make() }) as unknown as RecordInput] as const),
    ...scopeValues("user").map(([label, make]) => [`scope ${label}, ada@acme`, () => ({ ...note(ADA), scope: make() }) as unknown as RecordInput] as const),
    ['orgId an object whose toJSON returns "acme"', () => ({ ...note(ADA), orgId: { toJSON: () => "acme" } }) as unknown as RecordInput],
    ['ownerId an object whose toString returns "ada"', () => ({ ...note(ADA), ownerId: { toString: () => "ada" } }) as unknown as RecordInput]
  ];

  it.each(REAL)("a multi-tenant view over the $name store", async (real) => {
    const store = await real.create(mode);
    let writes = 0;
    const original = store.put.bind(store);
    store.put = async (...args: Parameters<MemoryStore["put"]>) => {
      writes += 1;
      return original(...args);
    };
    const view = createTenantScopedMemoryStore(store, ADA, { tenancy: "multi-tenant" });
    for (const [label, make] of RECORDS) {
      expect(await caught(() => view.put(make())), label).toMatchObject(refusal("put"));
    }
    // The boundary and the tenant gate come first, as in every store's put: a global record holding a function is
    // refused as a global put, not as data the view cannot copy.
    expect(await caught(() => view.put({ ...note(ADA), scope: "global", metadata: { onRead: () => "x" } } as unknown as RecordInput))).toMatchObject(refusal("put"));
    // Then the copy check, unchanged, for a record the gate passes.
    const copyRefusal = /^Refusing to write a memory record through a tenant view: (it is not plain data|record\[Symbol\(side\)\] is a symbol-keyed property)/;
    for (const [shape, input] of [
      ["a function in metadata", { ...note(ADA), metadata: { onRead: () => "card" } }],
      ["a Proxy", new Proxy({ ...note(ADA) }, {})],
      ["a symbol-keyed property", { ...note(ADA), [Symbol("side")]: "x" }]
    ] as const) {
      const error = await caught(() => view.put(input as unknown as RecordInput));
      expect(error, shape).toBeInstanceOf(TypeError);
      expect((error as Error).message, shape).toMatch(copyRefusal);
    }
    expect(writes, "the store's put was never called").toBe(0);
    // Each field is read once: a getter cannot pass the boundary with a string and reach the store with an object.
    let reads = 0;
    const written = await view.put({
      ...note(ADA),
      get scope() {
        reads += 1;
        return reads === 1 ? "user" : { toJSON: () => "global" };
      }
    } as unknown as RecordInput);
    expect([written.scope, reads, writes]).toEqual(["user", 1, 1]);
    expect(contents(await store.list(undefined, { allTenants: true }))).toEqual(["ada wants refunds by card"]);
  });

  it("a view taking the store's tenancy: multi-tenant as above; single-org the boundary's TypeError, as a single-org store's put (S4c repair: at c32ced013 the copy's TypeError, or MemoryTenantScopeError)", async () => {
    const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
    const view = createTenantScopedMemoryStore(store, ADA);
    for (const [label, make] of [...scopeValues("global"), ['orgId ["acme"]', () => "orgId"] as const]) {
      const input = label.startsWith("orgId") ? { ...note(ADA), orgId: ["acme"] } : { ...note(ADA), scope: make() };
      const error = await caught(() => view.put(input as unknown as RecordInput));
      if (mode === "multi-tenant") expect(error, label).toMatchObject(refusal("put"));
      else {
        expect(error, label).not.toBeInstanceOf(MemoryTenantScopeError);
        expect(error, label).toMatchObject({ name: "TypeError", message: expect.stringMatching(/^A memory put compares this record's (scope|orgId) as a string; it was given an object\.$/) });
      }
    }
    expect(await store.list(undefined, { allTenants: true })).toEqual([]);
  });
});

/** A driver's service: any use is counted and throws, so a call that reaches it is seen. */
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

describe.each(MODES)("%s: every backend driver, and a view over it (items 1 and 2)", (mode) => {
  it.each(DRIVERS)("%s", async (_name, build) => {
    for (const viewed of [false, true]) {
      const backend = service();
      const driver = build({ ...NO_LEGS, tenancy: mode }, backend);
      const store = viewed ? createTenantScopedMemoryStore(driver, ADA) : driver;
      const where = viewed ? "the view" : "the driver";
      for (const [label, operation, call] of filterCalls(store, "mem-1", false)) {
        if (viewed && (label.includes("allTenants") || label.includes("for ownerId") || label.startsWith("delete"))) continue; // the view names its own identity
        expectRefused(await caught(call), mode, operation, `${where}: ${label}`);
      }
      expect(backend.uses.count, `${where}: the service was never reached`).toBe(0);
      // The control: the same list with a string passes the boundary and reaches the store (FAISS reads its own file).
      const control = await caught(() => store.list("user", { identity: ADA }));
      if (control === undefined) expect(_name, `${where}: control`).toBe("faiss");
      else expect([control, backend.uses.count > 0], `${where}: control`).toMatchObject([{ message: "service reached" }, true]);
    }
    // S4c repair. HIGH 2: the driver's putExact (the administrator's write that keeps the record's id) checks the record's id,
    // scope and tenant ids through the boundary, in either tenancy, before its service. LOW: a query whose scopes is not an
    // array is the query guard's MemoryQueryValidationError before the service is read.
    {
      const backend = service();
      const driver = build({ ...NO_LEGS, tenancy: mode }, backend) as MemoryStore & { putExact(record: MemoryRecord): Promise<MemoryRecord> };
      const exact = { ...note(ADA), id: "mem-exact-1", createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z" } as MemoryRecord;
      const odd: ReadonlyArray<readonly [string, () => unknown]> = [
        ["scope", () => new String("global")],
        ["orgId", () => ["acme"]],
        ["ownerId", () => ({ toJSON: () => "ada" })],
        ["id", () => new String("mem-exact-1")]
      ];
      for (const [field, value] of odd) {
        const error = await caught(() => driver.putExact({ ...exact, [field]: value() } as unknown as MemoryRecord));
        expect(error, `putExact ${field}`).toBeInstanceOf(TypeError);
        expect((error as Error).message, `putExact ${field}`).toMatch(new RegExp(`^putExact keeps a record's ${field} only as a primitive \\(a string\\), so it wrote nothing: this record's ${field} is not one; it was given an object\\.$`));
      }
      for (const scopes of [{ includes: () => true }, "user", undefined]) {
        expect(await caught(() => driver.search({ text: "refunds", scopes, ...ADA } as unknown as MemoryQuery)), `search scopes ${String(scopes)}`).toBeInstanceOf(MemoryQueryValidationError);
      }
      expect(backend.uses.count, "putExact and search: the service was never reached").toBe(0);
      const control = await caught(() => driver.putExact(exact));
      expect((control as Error | undefined)?.message ?? "", "an honest putExact reaches the store").not.toMatch(/keeps a record's/);
    }
    // Item 1 on the driver: a multi-tenant view's put of a toJSON scope is the boundary's refusal, and nothing is written.
    const backend = service();
    const driver = build({ ...NO_LEGS, tenancy: mode }, backend);
    const writes: unknown[] = [];
    const writer = (driver as unknown as { inner?: Record<string, unknown> }).inner ?? (driver as unknown as Record<string, unknown>);
    if (driver instanceof PgVectorMemoryStore) writer["client"] = { query: async (_sql: string, payload: unknown) => (writes.push(payload), []) };
    else writer["putExact"] = async (written: MemoryRecord) => (writes.push(written), written);
    const view = createTenantScopedMemoryStore(driver, ADA, { tenancy: "multi-tenant" });
    for (const [label, makeScope] of [...scopeValues("global"), ...scopeValues("user")]) {
      expect(await caught(() => view.put({ ...note(ADA), scope: makeScope() } as unknown as RecordInput)), label).toMatchObject(refusal("put"));
    }
    expect([writes.length, backend.uses.count]).toEqual([0, 0]);
  });
});
