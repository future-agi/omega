/**
 * The tenant attack on a raw store's `list()` and `delete(id)` (C:M2; known issue "list() and delete() are
 * not tenant-aware" at 2afe4a0cc). Tenant B, acting with its own identity, lists the store and deletes
 * every id tenant A owns: it must see nothing of A's and remove nothing, and an id it may not see must get
 * the same answer as an id that does not exist. Variants of A's ids (case, whitespace, Unicode
 * normalization, zero-width and NUL characters, percent-encoding, full-width letters) are other tenants.
 * An identity key that is present but empty fails closed: it sees `global` records only, as a search that
 * names no tenant does. Every negative has a positive twin: A lists and deletes its own records, and a call
 * without an identity is still the administrator's, as before.
 *
 * Every case runs over each store that can be built without a daemon: the in-memory and file stores, the
 * read-only snapshot bundle (list only), the SQLite backend driver, and the nine backend drivers that ship
 * an in-process emulator of their service.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  AzureAISearchMemoryStore,
  DatabricksVectorSearchMemoryStore,
  FileMemoryStore,
  InMemoryMemoryStore,
  MemorySnapshotBundleStore,
  MochowMemoryStore,
  NeptuneAnalyticsMemoryStore,
  NeptuneMemoryStore,
  PineconeMemoryStore,
  S3VectorsMemoryStore,
  S3_VECTORS_EXACT_BLOB_KEY,
  S3_VECTORS_RECORD_BLOB_KEY,
  SqliteVectorMemoryStore,
  TrajectDbMemoryStore,
  TurbopufferMemoryStore,
  UpstashVectorMemoryStore,
  createTenantScopedMemoryStore,
  isMemoryConnector,
  memoryCallerMayDelete,
  type MemoryDeleteOptions,
  type MemoryIdentityOptions,
  type MemoryRecord,
  type MemoryScope,
  type MemoryScopeIdentity,
  type MemoryStore
} from "./index.js";
import { createAzureAISearchFakeService } from "./backends/memory-azure-ai-search-fake.js";
import { createFakeDatabricksTransport } from "./backends/memory-databricks-vector-search-fake.js";
import { createFakeMochowTransport } from "./backends/memory-mochow-fake.js";
import { createFakeNeptuneAnalyticsTransport } from "./backends/memory-neptune-analytics-fake.js";
import { createFakeNeptuneTransport } from "./backends/memory-neptune-fake.js";
import { createFakePineconeTransport } from "./backends/memory-pinecone-fake.js";
import { createFakeS3VectorsTransport } from "./backends/memory-s3-vectors-fake.js";
import { createFakeTurbopufferTransport } from "./backends/memory-turbopuffer-fake.js";
import { createFakeUpstashVectorIndex } from "./backends/memory-upstash-vector-fake.js";

const fileStore = (file: string, options: ConstructorParameters<typeof FileMemoryStore>[1] = {}): FileMemoryStore => new FileMemoryStore(file, { ...options, encryption: false });

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-list-delete-tenancy-"));
  dirs.push(dir);
  return dir;
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;

interface Tenant {
  readonly identity: Required<MemoryScopeIdentity>;
  readonly secret: string;
}
/** Tenant A's ids carry a precomposed "é" (U+00E9) so the decomposed spelling is a real, distinct variant. */
const ACME: Tenant = {
  identity: { orgId: "acmé", workspaceId: "acmé-ws", agentId: "acmé-agent", ownerId: "acmé-owner", sessionId: "acmé-session" },
  secret: "ACMESECRET"
};
const GLOBEX: Tenant = {
  identity: { orgId: "globex", workspaceId: "globex-ws", agentId: "globex-agent", ownerId: "globex-owner", sessionId: "globex-session" },
  secret: "GLOBEXSECRET"
};
const SHARED = "SHAREDHANDBOOK the office opens at nine";

/** One tenant's records in every tenant-bound scope, plus a `global` record that names its owner. */
function tenantRecords(tenant: Tenant): RecordInput[] {
  const id = tenant.identity;
  const base = { tags: ["tenancy"], importance: 0.5 };
  return [
    { ...base, scope: "org", orgId: id.orgId, content: `${tenant.secret} org note` },
    { ...base, scope: "workspace", orgId: id.orgId, workspaceId: id.workspaceId, content: `${tenant.secret} workspace note` },
    { ...base, scope: "agent", orgId: id.orgId, workspaceId: id.workspaceId, agentId: id.agentId, content: `${tenant.secret} agent note` },
    { ...base, scope: "user", orgId: id.orgId, workspaceId: id.workspaceId, ownerId: id.ownerId, content: `${tenant.secret} user note` },
    { ...base, scope: "session", orgId: id.orgId, sessionId: id.sessionId, ownerId: id.ownerId, content: `${tenant.secret} session note` },
    { ...base, scope: "global", ownerId: id.ownerId, content: `${tenant.secret} global note that names its owner` }
  ];
}

const ALL_SCOPES: readonly MemoryScope[] = ["global", "org", "workspace", "agent", "user", "session"];

/** Each variant maps one id to a different string that a careless comparison could take for the same tenant. */
const VARIANTS: ReadonlyArray<readonly [string, (value: string) => string]> = [
  ["upper case", (value) => value.toUpperCase()],
  ["title case", (value) => value.charAt(0).toUpperCase() + value.slice(1)],
  ["leading space", (value) => ` ${value}`],
  ["trailing space", (value) => `${value} `],
  ["trailing tab and newline", (value) => `${value}\t\n`],
  ["decomposed é (NFD)", (value) => value.normalize("NFD")],
  ["zero-width space", (value) => `${value.slice(0, 2)}​${value.slice(2)}`],
  ["trailing NUL", (value) => `${value}\u0000`],
  ["percent-encoded first letter", (value) => `%${value.charCodeAt(0).toString(16)}${value.slice(1)}`],
  ["percent-encoded UTF-8", (value) => encodeURIComponent(value)],
  ["full-width letters", (value) => value.replace(/[a-z]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) + 0xfee0))]
];

function variantIdentity(identity: Required<MemoryScopeIdentity>, variant: (value: string) => string): MemoryScopeIdentity {
  return {
    orgId: variant(identity.orgId),
    workspaceId: variant(identity.workspaceId),
    agentId: variant(identity.agentId),
    ownerId: variant(identity.ownerId),
    sessionId: variant(identity.sessionId)
  };
}

interface Factory {
  readonly name: string;
  /** `false` for a read-only store: its `delete` throws for everyone, so only `list` is attacked. */
  readonly deletes: boolean;
  create(inputs: readonly RecordInput[]): Promise<MemoryStore>;
}

async function putAll(store: MemoryStore, inputs: readonly RecordInput[]): Promise<MemoryStore> {
  for (const input of inputs) {
    await store.put(input);
  }
  return store;
}

const NO_LEGS = { embedder: null, lexical: null } as const;
const S3_BUCKET = "omega-tenancy-bucket";

const factories: readonly Factory[] = [
  { name: "in-memory", deletes: true, create: (inputs) => putAll(new InMemoryMemoryStore(NO_LEGS), inputs) },
  {
    name: "file",
    deletes: true,
    create: async (inputs) => putAll(fileStore(path.join(await scratchDir(), "memory.json"), NO_LEGS), inputs)
  },
  {
    name: "snapshot-bundle",
    deletes: false,
    create: async (inputs) => {
      const source = (await putAll(new InMemoryMemoryStore(NO_LEGS), inputs)) as InMemoryMemoryStore;
      return new MemorySnapshotBundleStore(await source.exportSnapshot());
    }
  },
  {
    name: "sqlite-vector",
    deletes: true,
    create: async (inputs) => putAll(await SqliteVectorMemoryStore.open(path.join(await scratchDir(), "memory.db"), NO_LEGS), inputs)
  },
  {
    name: "trajectdb",
    deletes: true,
    create: async (inputs) => putAll(await TrajectDbMemoryStore.open(path.join(await scratchDir(), "memory.tedge"), NO_LEGS), inputs)
  },
  {
    name: "pinecone (emulator)",
    deletes: true,
    create: async (inputs) => putAll(await PineconeMemoryStore.open({ ...NO_LEGS, client: createFakePineconeTransport({ dimension: 32 }) }), inputs)
  },
  {
    name: "s3-vectors (emulator)",
    deletes: true,
    create: async (inputs) => {
      const client = createFakeS3VectorsTransport({
        vectorBucketName: S3_BUCKET,
        indexes: {
          "omega-memory-records": { dimension: 1, nonFilterableMetadataKeys: [S3_VECTORS_RECORD_BLOB_KEY] },
          "omega-memory-vectors": { dimension: 32, nonFilterableMetadataKeys: [S3_VECTORS_EXACT_BLOB_KEY] }
        }
      });
      return putAll(await S3VectorsMemoryStore.open({ ...NO_LEGS, client, vectorBucketName: S3_BUCKET }), inputs);
    }
  },
  {
    name: "turbopuffer (emulator)",
    deletes: true,
    create: async (inputs) => putAll(await TurbopufferMemoryStore.open({ ...NO_LEGS, client: createFakeTurbopufferTransport() }), inputs)
  },
  {
    name: "upstash-vector (emulator)",
    deletes: true,
    create: async (inputs) =>
      putAll(await UpstashVectorMemoryStore.open({ ...NO_LEGS, client: createFakeUpstashVectorIndex({ dimension: 32 }).client }), inputs)
  },
  {
    name: "azure-ai-search (emulator)",
    deletes: true,
    create: async (inputs) =>
      putAll(await AzureAISearchMemoryStore.open({ ...NO_LEGS, client: createAzureAISearchFakeService().client, indexPrefix: "tenancy" }), inputs)
  },
  {
    name: "databricks-vector-search (emulator)",
    deletes: true,
    create: async (inputs) => {
      const client = createFakeDatabricksTransport({
        indexes: {
          "main.omega.memory_records": { embeddingColumn: "embedding", embeddingDimension: 2 },
          "main.omega.memory_vectors": { embeddingColumn: "embedding", embeddingDimension: 32 }
        }
      });
      return putAll(
        await DatabricksVectorSearchMemoryStore.open({
          ...NO_LEGS,
          client,
          recordsIndex: "main.omega.memory_records",
          vectorsIndex: "main.omega.memory_vectors"
        }),
        inputs
      );
    }
  },
  {
    name: "mochow (emulator)",
    deletes: true,
    create: async (inputs) => {
      const client = createFakeMochowTransport({
        database: "omega_tenancy",
        tables: {
          omega_memory_records: {
            fields: [
              { fieldName: "id", fieldType: "STRING", primaryKey: true },
              { fieldName: "seq", fieldType: "UINT64" },
              { fieldName: "scope", fieldType: "STRING" },
              { fieldName: "record", fieldType: "STRING" }
            ]
          },
          omega_memory_vectors: {
            fields: [
              { fieldName: "id", fieldType: "STRING", primaryKey: true },
              { fieldName: "recordId", fieldType: "STRING" },
              { fieldName: "space", fieldType: "STRING" },
              { fieldName: "embedderId", fieldType: "STRING" },
              { fieldName: "exact", fieldType: "STRING" },
              { fieldName: "vector", fieldType: "FLOAT_VECTOR", dimension: 32 }
            ]
          }
        }
      });
      return putAll(await MochowMemoryStore.open({ ...NO_LEGS, client, database: "omega_tenancy" }), inputs);
    }
  },
  {
    name: "neptune (emulator)",
    deletes: true,
    create: async (inputs) => putAll(await NeptuneMemoryStore.open({ ...NO_LEGS, client: createFakeNeptuneTransport() }), inputs)
  },
  {
    name: "neptune-analytics (emulator)",
    deletes: true,
    create: async (inputs) =>
      putAll(await NeptuneAnalyticsMemoryStore.open({ ...NO_LEGS, client: createFakeNeptuneAnalyticsTransport({ vectorDimension: 32 }) }), inputs)
  }
];

const CORPUS: readonly RecordInput[] = [
  ...tenantRecords(ACME),
  ...tenantRecords(GLOBEX),
  { scope: "global", content: SHARED, tags: ["handbook"], importance: 0.5 }
];

const as = (identity: MemoryScopeIdentity): MemoryDeleteOptions => ({ identity });
const contents = (records: readonly MemoryRecord[]): string[] => records.map((record) => record.content).sort();
const ofTenant = (records: readonly MemoryRecord[], tenant: Tenant): MemoryRecord[] =>
  records.filter((record) => record.content.includes(tenant.secret));
const expectedFor = (tenant: Tenant): string[] =>
  [...tenantRecords(tenant).map((record) => record.content), SHARED].sort();
/** What a search naming no tenant sees, and so what an empty identity lists: every `global` record. */
const GLOBAL_CONTENTS = CORPUS.filter((record) => record.scope === "global").map((record) => record.content).sort();

async function deleteEntries(store: MemoryStore): Promise<number> {
  if (!isMemoryConnector(store)) {
    return 0;
  }
  return (await store.listOperations()).filter((operation) => operation.kind === "record.delete").length;
}

describe.each(factories)("list() and delete(id) as a tenant: $name", (factory) => {
  it("tenant B's list holds none of A's records, in every scope, and B's own records are all there", async () => {
    const store = await factory.create(CORPUS);
    const seen = await store.list(undefined, as(GLOBEX.identity));
    expect(ofTenant(seen, ACME)).toEqual([]);
    expect(contents(seen)).toEqual(expectedFor(GLOBEX));
    for (const scope of ALL_SCOPES) {
      const scoped = await store.list(scope, as(GLOBEX.identity));
      expect(ofTenant(scoped, ACME), `scope ${scope}`).toEqual([]);
      expect(scoped.every((record) => record.scope === scope), `scope ${scope}`).toBe(true);
    }
    // The positive twin: the administrator's list still sees both tenants.
    expect(ofTenant(await store.list(), ACME)).toHaveLength(6);
  });

  it("tenant B holding every one of A's ids deletes nothing, and gets the answer an unknown id gets", async () => {
    const store = await factory.create(CORPUS);
    const acmeIds = ofTenant(await store.list(), ACME).map((record) => record.id);
    expect(acmeIds).toHaveLength(6);
    if (!factory.deletes) {
      // A read-only store refuses every delete, B's included, and the records stay.
      for (const id of acmeIds) {
        await expect(store.delete(id, as(GLOBEX.identity)), id).rejects.toThrow(/read-only/);
      }
      expect(ofTenant(await store.list(), ACME)).toHaveLength(6);
      return;
    }
    const loggedBefore = await deleteEntries(store);
    for (const id of acmeIds) {
      expect(await store.delete(id, as(GLOBEX.identity)), id).toBe(false);
      expect(await store.delete(id, { ...as(GLOBEX.identity), redactContent: true }), id).toBe(false);
    }
    expect(await store.delete("mem_guessed_id_that_does_not_exist", as(GLOBEX.identity))).toBe(false);
    const after = await store.list();
    expect(contents(ofTenant(after, ACME))).toEqual(tenantRecords(ACME).map((record) => record.content).sort());
    expect(await deleteEntries(store)).toBe(loggedBefore);
    // The count is live: a delete B may make is logged, on the stores that keep an operation log. B's
    // `global` note is not one (S4, below), so the twin is a tenant-bound record whatever the list order.
    const own = ofTenant(after, GLOBEX).find((record) => record.scope !== "global")!;
    expect(await store.delete(own.id, as(GLOBEX.identity)), own.content).toBe(true);
    expect(await deleteEntries(store)).toBe(isMemoryConnector(store) ? loggedBefore + 1 : loggedBefore);
  });

  it.each(VARIANTS)("a variant of A's ids (%s) is another tenant: it lists and deletes nothing of A's", async (_label, variant) => {
    const store = await factory.create(CORPUS);
    const identity = variantIdentity(ACME.identity, variant);
    expect(Object.values(identity).some((value, index) => value === Object.values(ACME.identity)[index])).toBe(false);
    expect(ofTenant(await store.list(undefined, as(identity)), ACME)).toEqual([]);
    if (factory.deletes) {
      for (const record of ofTenant(await store.list(), ACME)) {
        expect(await store.delete(record.id, as(identity)), record.content).toBe(false);
      }
      expect(ofTenant(await store.list(), ACME)).toHaveLength(6);
    }
    // The exact ids, by contrast, are tenant A.
    expect(contents(await store.list(undefined, as(ACME.identity)))).toEqual(expectedFor(ACME));
  });

  it("an identity key that is present but empty fails closed: it lists `global` records only and deletes no tenant-bound record", async () => {
    const store = await factory.create(CORPUS);
    const dropped: ReadonlyArray<readonly [string, MemoryDeleteOptions]> = [
      ["identity: undefined", { identity: undefined }],
      ["identity: null", { identity: null } as unknown as MemoryDeleteOptions],
      ["identity: a string", { identity: "acmé" } as unknown as MemoryDeleteOptions],
      ["identity: {}", { identity: {} }],
      ["identity: ids set to undefined", { identity: { ownerId: undefined, orgId: undefined } } as unknown as MemoryDeleteOptions]
    ];
    for (const [label, options] of dropped) {
      expect(contents(await store.list(undefined, options)), label).toEqual(GLOBAL_CONTENTS);
    }
    if (factory.deletes) {
      const bound = ofTenant(await store.list(), ACME).filter((record) => record.scope !== "global");
      expect(bound).toHaveLength(5);
      for (const [label, options] of dropped) {
        for (const record of bound) {
          expect(await store.delete(record.id, options), `${label}: ${record.content}`).toBe(false);
        }
      }
      expect(ofTenant(await store.list(), ACME)).toHaveLength(6);
    }
  });

  it("tenant A lists exactly its own records and deletes its own (the positive twin)", async () => {
    const store = await factory.create(CORPUS);
    expect(contents(await store.list(undefined, as(ACME.identity)))).toEqual(expectedFor(ACME));
    if (!factory.deletes) return;
    const own = ofTenant(await store.list(undefined, as(ACME.identity)), ACME).find((record) => record.scope === "user");
    expect(own).toBeDefined();
    expect(await store.delete(own!.id, as(ACME.identity))).toBe(true);
    const after = await store.list();
    expect(after.some((record) => record.id === own!.id)).toBe(false);
    expect(ofTenant(after, ACME)).toHaveLength(5);
    expect(ofTenant(after, GLOBEX)).toHaveLength(6);
  });

  it("without an identity, list() and delete(id) are the administrator's, exactly as before", async () => {
    const store = await factory.create(CORPUS);
    const all = await store.list();
    expect(contents(all)).toEqual(CORPUS.map((record) => record.content).sort());
    const noKey: MemoryIdentityOptions = {};
    expect(contents(await store.list(undefined, noKey))).toEqual(contents(all));
    if (!factory.deletes) {
      await expect(store.delete(all[0]!.id)).rejects.toThrow(/read-only/);
      return;
    }
    const target = ofTenant(all, ACME)[0]!;
    expect(await store.delete(target.id, { redactContent: true })).toBe(true);
    expect((await store.list()).some((record) => record.id === target.id)).toBe(false);
  });
});

describe("FileMemoryStore: a delete for one tenant checks the record again inside the write lock", () => {
  /** One instance acts for GLOBEX and holds record X as GLOBEX's; another process then re-binds X to ACME on disk. */
  async function rebindOnDisk() {
    const file = path.join(await scratchDir(), "memory.json");
    const id = GLOBEX.identity;
    const writer = fileStore(file, NO_LEGS);
    const x = await writer.put({ scope: "user", orgId: id.orgId, workspaceId: id.workspaceId, ownerId: id.ownerId, content: "GLOBEX note X", tags: [], importance: 0.5 });
    const actingForGlobex = fileStore(file, NO_LEGS);
    expect(contents(await actingForGlobex.list(undefined, as(id)))).toEqual(["GLOBEX note X"]);
    const document = JSON.parse(await readFile(file, "utf8")) as { records: Array<Record<string, unknown>> };
    const acme = ACME.identity;
    Object.assign(document.records.find((record) => record["id"] === x.id)!, {
      orgId: acme.orgId,
      workspaceId: acme.workspaceId,
      ownerId: acme.ownerId,
      content: "ACME record now at id X, longer so the file's size changes"
    });
    await writeFile(file, `${JSON.stringify(document, null, 2)}\n`);
    const onDisk = async () => contents(await fileStore(file, NO_LEGS).list());
    return { x, actingForGlobex, onDisk };
  }

  it("the check before the lock reloads the file, sees ACME's record and refuses", async () => {
    const { x, actingForGlobex, onDisk } = await rebindOnDisk();
    expect(await actingForGlobex.delete(x.id, as(GLOBEX.identity))).toBe(false);
    expect(await onDisk()).toEqual(["ACME record now at id X, longer so the file's size changes"]);
  });

  it("when the check before the lock ran on the stale cache, the check inside the lock refuses", async () => {
    const { x, actingForGlobex, onDisk } = await rebindOnDisk();
    // The first stamp read reports the file unchanged, so the first check passes on the cached GLOBEX record;
    // the write lock's merge then reads the file as it is.
    const internals = actingForGlobex as unknown as { fileStamp(): Promise<string | undefined>; writtenStamp: string | undefined };
    const realStamp = internals.fileStamp.bind(actingForGlobex);
    let calls = 0;
    internals.fileStamp = async () => {
      calls += 1;
      return calls === 1 ? internals.writtenStamp : realStamp();
    };
    expect(await actingForGlobex.delete(x.id, as(GLOBEX.identity))).toBe(false);
    expect(calls).toBeGreaterThan(1);
    expect(await onDisk()).toEqual(["ACME record now at id X, longer so the file's size changes"]);
  });
});

/*
 * Delete authority (S4). A tenant sees records it does not own: every `global` record its identity does not
 * contradict, and an owner-less `session` record, which whoever names the session sees. Seeing one must not
 * let the tenant delete it. With an identity, `delete(id)` removes only the caller's own records, those bound
 * to a tenant through their scope with every id of that binding named by the caller, present and equal; a
 * shared record is deleted only on the administrator's path, without an identity. What a tenant can see does
 * not change: `search()` and `list(scope, { identity })` return the shared records they returned before.
 */
const ACME_GLOBAL = `${ACME.secret} global note that names its owner`;
const GLOBEX_GLOBAL = `${GLOBEX.secret} global note that names its owner`;
const SESSION_SHARED = "SESSIONSHARED a note the whole session sees, written without an owner";
/** S2's corpus plus an owner-less `session` record in GLOBEX's session. */
const SHARING_CORPUS: readonly RecordInput[] = [
  ...CORPUS,
  { scope: "session", orgId: GLOBEX.identity.orgId, sessionId: GLOBEX.identity.sessionId, content: SESSION_SHARED, tags: ["tenancy"], importance: 0.5 }
];
/** GLOBEX naming no owner: its view then also holds ACME's owner-named global note and the session's owner-less note. */
const GLOBEX_NO_OWNER: MemoryScopeIdentity = {
  orgId: GLOBEX.identity.orgId,
  workspaceId: GLOBEX.identity.workspaceId,
  agentId: GLOBEX.identity.agentId,
  sessionId: GLOBEX.identity.sessionId
};
const SHARED_QUERY = "global note names owner handbook office opens nine session sees written";
const isShared = (record: MemoryRecord): boolean => record.scope === "global" || record.content === SESSION_SHARED;

describe.each(factories)("delete authority: an identity deletes only its own tenant's records: $name", (factory) => {
  it("tenant B sees the global records, through search and list, and deleting one returns false and keeps it", async () => {
    const store = await factory.create(SHARING_CORPUS);
    const globals = (await store.list()).filter((record) => record.scope === "global");
    expect(contents(globals)).toEqual([ACME_GLOBAL, GLOBEX_GLOBAL, SHARED].sort());
    const seen = await store.list("global", as(GLOBEX.identity));
    expect(contents(seen)).toEqual([GLOBEX_GLOBAL, SHARED].sort());
    const found = await store.search({ text: SHARED_QUERY, scopes: ["global"], ...GLOBEX.identity, limit: 50 });
    expect(contents(found.map((result) => result.record))).toEqual(contents(seen));
    if (!factory.deletes) return;
    const logged = await deleteEntries(store);
    for (const record of seen) {
      expect(await store.delete(record.id, as(GLOBEX.identity)), record.content).toBe(false);
      expect(await store.delete(record.id, { ...as(GLOBEX.identity), redactContent: true }), record.content).toBe(false);
      expect(await store.delete(record.id, as(ACME.identity)), `ACME: ${record.content}`).toBe(false);
    }
    expect(contents((await store.list()).filter((record) => record.scope === "global"))).toEqual(contents(globals));
    expect(contents(await store.list("global", as(GLOBEX.identity)))).toEqual(contents(seen));
    expect(await deleteEntries(store)).toBe(logged);
  });

  it("another tenant's global note and the session's owner-less note, both in B's view, are not B's to delete", async () => {
    const store = await factory.create(SHARING_CORPUS);
    const seen = await store.list(undefined, as(GLOBEX_NO_OWNER));
    const shared = seen.filter(isShared);
    expect(contents(shared)).toEqual([ACME_GLOBAL, GLOBEX_GLOBAL, SHARED, SESSION_SHARED].sort());
    const found = await store.search({ text: SHARED_QUERY, scopes: ["global", "session"], ...GLOBEX_NO_OWNER, limit: 50 });
    expect(contents(found.map((result) => result.record))).toEqual(contents(shared));
    if (!factory.deletes) return;
    const logged = await deleteEntries(store);
    for (const record of shared) {
      expect(await store.delete(record.id, as(GLOBEX_NO_OWNER)), record.content).toBe(false);
    }
    expect(contents((await store.list()).filter(isShared))).toEqual(contents(shared));
    expect(await deleteEntries(store)).toBe(logged);
    // The rest of this view is the caller's own: GLOBEX's org, workspace and agent notes, which name no owner.
    const own = seen.filter((record) => !isShared(record));
    expect(own.map((record) => record.scope).sort()).toEqual(["agent", "org", "workspace"]);
    for (const record of own) {
      expect(await store.delete(record.id, as(GLOBEX_NO_OWNER)), record.content).toBe(true);
    }
    expect(await deleteEntries(store)).toBe(isMemoryConnector(store) ? logged + 3 : logged);
  });

  it("the id that binds a record is not enough: B's ids under another organization or workspace delete none of the records they cannot see", async () => {
    // Two organizations can both have a user, agent or session with the same id, so the id that binds a record
    // is not enough: the record must also be one this identity may see.
    const store = await factory.create(SHARING_CORPUS);
    const elsewhere: ReadonlyArray<readonly [string, MemoryScopeIdentity]> = [
      ["another organization", { ...GLOBEX.identity, orgId: "initech" }],
      ["another workspace", { ...GLOBEX.identity, workspaceId: "initech-ws" }]
    ];
    const bound = ofTenant(await store.list(), GLOBEX).filter((record) => record.scope !== "global");
    expect(bound).toHaveLength(5);
    for (const [label, identity] of elsewhere) {
      const seen = new Set((await store.list(undefined, as(identity))).map((record) => record.id));
      for (const record of bound) {
        if (seen.has(record.id)) continue;
        if (factory.deletes) expect(await store.delete(record.id, as(identity)), `${label}: ${record.content}`).toBe(false);
      }
      expect([...seen].filter((id) => bound.some((record) => record.id === id)).length, label).toBeLessThan(bound.length);
    }
    expect(ofTenant(await store.list(), GLOBEX).filter((record) => record.scope !== "global")).toHaveLength(5);
  });

  it("an identity key that is present but empty deletes no record at all, the global ones included", async () => {
    const store = await factory.create(SHARING_CORPUS);
    const dropped: readonly MemoryDeleteOptions[] = [
      { identity: undefined },
      { identity: null } as unknown as MemoryDeleteOptions,
      { identity: {} },
      { identity: { ownerId: undefined } } as unknown as MemoryDeleteOptions
    ];
    const globals = (await store.list()).filter((record) => record.scope === "global");
    for (const options of dropped) {
      expect(contents(await store.list(undefined, options))).toEqual(contents(globals));
    }
    if (!factory.deletes) return;
    for (const options of dropped) {
      for (const record of globals) {
        expect(await store.delete(record.id, options), record.content).toBe(false);
      }
    }
    expect((await store.list()).filter((record) => record.scope === "global")).toHaveLength(3);
  });

  it.each(VARIANTS)("a variant (%s) of a tenant's ids, or of a shared record's id, deletes nothing", async (_label, variant) => {
    const store = await factory.create(SHARING_CORPUS);
    const shared = (await store.list()).find((record) => record.content === SHARED)!;
    // ACME's ids, varied: every one of them differs (they carry a precomposed é), so this is another caller,
    // and it still sees the unbound global record.
    const varied = variantIdentity(ACME.identity, variant);
    expect(Object.values(varied).some((value, index) => value === Object.values(ACME.identity)[index])).toBe(false);
    expect(contents(await store.list("global", as(varied)))).toEqual([SHARED]);
    if (!factory.deletes) return;
    expect(await store.delete(shared.id, as(varied))).toBe(false);
    expect(await store.delete(variant(shared.id), as(ACME.identity))).toBe(false);
    expect(await store.delete(variant(shared.id), as(varied))).toBe(false);
    expect((await store.list()).some((record) => record.id === shared.id)).toBe(true);
  });

  it("B deletes its own records in every tenant-bound scope, and the administrator deletes every shared one (the positive twins)", async () => {
    const store = await factory.create(SHARING_CORPUS);
    const own = ofTenant(await store.list(undefined, as(GLOBEX.identity)), GLOBEX).filter((record) => record.scope !== "global");
    expect(own.map((record) => record.scope).sort()).toEqual(["agent", "org", "session", "user", "workspace"]);
    if (!factory.deletes) return;
    const logged = await deleteEntries(store);
    for (const record of own) {
      expect(await store.delete(record.id, as(GLOBEX.identity)), record.content).toBe(true);
    }
    const shared = (await store.list()).filter(isShared);
    expect(shared).toHaveLength(4);
    for (const record of shared) {
      expect(await store.delete(record.id), record.content).toBe(true);
    }
    const left = await store.list();
    expect(left.filter(isShared)).toEqual([]);
    expect(ofTenant(left, GLOBEX)).toEqual([]);
    expect(contents(ofTenant(left, ACME))).toEqual(tenantRecords(ACME).filter((record) => record.scope !== "global").map((record) => record.content).sort());
    expect(await deleteEntries(store)).toBe(isMemoryConnector(store) ? logged + 9 : logged);
  });
});

/*
 * An owner given as `null` is no owner (S4, B1). Reads treat a `session` record's `null` owner as none, so such a
 * record is shared by whoever names the session, exactly like one written without an owner. A caller that gives its
 * own owner as `null` must not count `null` on both sides as a present, equal owner: the record is still no caller's
 * own. A JSON client, or a restored bundle, can write such a record, and a JavaScript caller can build such an
 * identity (`ownerId: user?.id ?? null`).
 */
const SESSION_NULL_OWNER = "SESSIONNULLOWNER a session note whose owner was written as null";
const NULL_OWNER_CORPUS: readonly RecordInput[] = [
  ...SHARING_CORPUS,
  {
    scope: "session",
    orgId: GLOBEX.identity.orgId,
    sessionId: GLOBEX.identity.sessionId,
    ownerId: null as unknown as string,
    content: SESSION_NULL_OWNER,
    tags: ["tenancy"],
    importance: 0.5
  }
];
// Each caller names the session's organization. NULL_OWNER_CALLERS_WITHOUT_ORG name none: a single-org store (the
// default) takes them and they own neither note; a multi-tenant one refuses them before the owner is looked at (S4b).
const NULL_OWNER_CALLERS: ReadonlyArray<readonly [string, MemoryScopeIdentity]> = [
  ["the session id and a null owner", { orgId: GLOBEX.identity.orgId, sessionId: GLOBEX.identity.sessionId, ownerId: null } as unknown as MemoryScopeIdentity],
  ["GLOBEX naming a null owner", { ...GLOBEX_NO_OWNER, ownerId: null } as unknown as MemoryScopeIdentity],
  ["the session id alone", { orgId: GLOBEX.identity.orgId, sessionId: GLOBEX.identity.sessionId }]
];
const NULL_OWNER_CALLERS_WITHOUT_ORG: ReadonlyArray<readonly [string, MemoryScopeIdentity]> = [
  ["the session id and a null owner, no org", { sessionId: GLOBEX.identity.sessionId, ownerId: null } as unknown as MemoryScopeIdentity],
  ["the session id alone, no org", { sessionId: GLOBEX.identity.sessionId }]
];

describe.each(factories)("delete authority: an owner given as null is no owner: $name", (factory) => {
  it("a caller naming a null owner sees the session's owner-less notes and deletes neither, raw or through its view; the administrator deletes them", async () => {
    const store = await factory.create(NULL_OWNER_CORPUS);
    const all = await store.list();
    const nullOwner = all.find((record) => record.content === SESSION_NULL_OWNER)!;
    // The attack needs a record that carries the null: the store kept the owner as written.
    expect(nullOwner.ownerId).toBeNull();
    const notes = all.filter((record) => record.content === SESSION_NULL_OWNER || record.content === SESSION_SHARED);
    expect(notes).toHaveLength(2);
    for (const [label, identity] of NULL_OWNER_CALLERS) {
      // Reads treat the null owner as none, so every one of these callers sees both notes.
      const seen = new Set((await store.list("session", as(identity))).map((record) => record.id));
      for (const note of notes) {
        expect(seen.has(note.id), `${label} sees ${note.content}`).toBe(true);
        expect(memoryCallerMayDelete(note, as(identity)), `${label}: ${note.content}`).toBe(false);
      }
    }
    for (const [label, identity] of NULL_OWNER_CALLERS_WITHOUT_ORG) {
      for (const note of notes) {
        expect(memoryCallerMayDelete(note, as(identity)), `${label}: ${note.content}`).toBe(false);
        expect(() => memoryCallerMayDelete(note, as(identity), "multi-tenant"), `${label}: ${note.content}`).toThrow(/no orgId/);
      }
    }
    if (!factory.deletes) return;
    const logged = await deleteEntries(store);
    for (const [label, identity] of NULL_OWNER_CALLERS) {
      const view = createTenantScopedMemoryStore(store, identity);
      for (const note of notes) {
        expect(await store.delete(note.id, as(identity)), `${label}: ${note.content}`).toBe(false);
        expect(await store.delete(note.id, { ...as(identity), redactContent: true }), `${label}: ${note.content}`).toBe(false);
        expect(await view.delete(note.id), `${label}, through its view: ${note.content}`).toBe(false);
      }
    }
    for (const [label, identity] of NULL_OWNER_CALLERS_WITHOUT_ORG) {
      const view = createTenantScopedMemoryStore(store, identity);
      const multiTenant = createTenantScopedMemoryStore(store, identity, { tenancy: "multi-tenant" });
      for (const note of notes) {
        expect(await store.delete(note.id, as(identity)), `${label}: ${note.content}`).toBe(false);
        expect(await view.delete(note.id), `${label}, through its view: ${note.content}`).toBe(false);
        await expect(multiTenant.delete(note.id), `${label}, through a multi-tenant view: ${note.content}`).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
      }
    }
    expect((await store.list()).filter((record) => notes.some((note) => note.id === record.id))).toHaveLength(2);
    expect(await deleteEntries(store)).toBe(logged);
    // The positive twins: GLOBEX, naming its owner, deletes its own session note; the administrator deletes both shared ones.
    const own = all.find((record) => record.content === `${GLOBEX.secret} session note`)!;
    expect(await store.delete(own.id, as(GLOBEX.identity))).toBe(true);
    for (const note of notes) {
      expect(await store.delete(note.id), note.content).toBe(true);
    }
    expect(await deleteEntries(store)).toBe(isMemoryConnector(store) ? logged + 3 : logged);
  });
});
