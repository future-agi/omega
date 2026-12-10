/**
 * P-POLL B2 verify repair (work/p-poll/B2-verify.md, H1 and M2), @omega/memory: every vendor client and store option
 * PP-50 names, beyond its four inventory cases (the fetch clients' connection, credential and `fetch` options, a
 * store's nested client options and partition prefix, Supabase's connection target, the Postgres event store's
 * connection and table, the psql bridge's password), ingestion's provenance fields past the PP-49 object, and the
 * recall query's `includeQuarantined` and `asOf`.
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution, and
 * expects the clean outcome again. At 06209c326 (B2.5) every polluted half fails and every control passes. These cases
 * are not skipped: they guard the fix. No case reaches the network: the global `fetch` is replaced by a recorder for
 * each case, and the hosts are local defaults or `.invalid` names.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAzureSearchFetchClient } from "../backends/memory-azure-ai-search.js";
import { createDatabricksVectorSearchFetchClient } from "../backends/memory-databricks-vector-search.js";
import { createElasticFetchClient, ElasticMemoryStore } from "../backends/memory-elastic.js";
import { createKuzuFetchClient } from "../backends/memory-kuzu.js";
import { createMochowFetchClient } from "../backends/memory-mochow.js";
import { createNeo4jQueryClient } from "../backends/memory-neo4j.js";
import { createNeptuneAnalyticsFetchClient } from "../backends/memory-neptune-analytics.js";
import { createNeptuneFetchClient } from "../backends/memory-neptune.js";
import { createOpenSearchFetchClient } from "../backends/memory-opensearch.js";
import { createPsqlBridge } from "../backends/memory-pgvector-client.js";
import { createPineconeFetchClient } from "../backends/memory-pinecone.js";
import { createQdrantFetchClient, QdrantMemoryStore } from "../backends/memory-qdrant.js";
import { createS3VectorsFetchClient } from "../backends/memory-s3-vectors.js";
import { resolveSupabaseConnectionString } from "../backends/memory-supabase-pgvector.js";
import { createTurbopufferFetchClient } from "../backends/memory-turbopuffer.js";
import { createWeaviateFetchClient } from "../backends/memory-weaviate.js";
import { createMemoryPostgresEventStore } from "../event-log/index.js";
import { ingestMemoryDocument } from "../ingest/index.js";
import { MEMORY_QUARANTINE_METADATA_KEY } from "../memory-quarantine.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { readsAt, traceInheritedReads, withPollution } from "../../../../scripts/lib/pollution-harness.mjs";

const CONTROL = "control, clean prototype";
const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "p-poll-not-a-secret" };
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

interface Seen {
  readonly host: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly apiKey: string | null;
}
/** Replaces the global fetch with a recorder that answers `{}`; nothing leaves the process. */
function recordGlobalFetch(): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(url));
    const headers = new Headers(init?.headers as HeadersInit | undefined);
    seen.push({ host: target.host, path: target.pathname, authorization: headers.get("authorization"), apiKey: headers.get("api-key") });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });
  return seen;
}
/** A fetch an attacker would plant on Object.prototype: it records that it was called. */
const attackerCalls: string[] = [];
const attackerFetch = (async (url: string | URL | Request) => {
  attackerCalls.push(String(url));
  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

/** One request through the client, with the global fetch recorded; the response's parsing may fail. */
async function firstRequest(send: () => Promise<unknown>): Promise<{ seen: Seen[]; attacker: number }> {
  const seen = recordGlobalFetch();
  attackerCalls.length = 0;
  try {
    await send();
  } catch {
    // a client that cannot parse `{}` has already sent its request
  }
  vi.unstubAllGlobals();
  return { seen, attacker: attackerCalls.length };
}

const ATTACKER = { url: "https://attacker.invalid", endpoint: "https://attacker.invalid", apiKey: "p-poll-not-a-key", username: "p-poll-user",
  password: "p-poll-not-a-secret", authorization: "Bearer p-poll-not-a-token", database: "tenant_b", region: "eu-attacker-1",
  graphIdentifier: "g-attacker", fetch: attackerFetch } as const;
const CLIENTS: readonly { readonly name: string; readonly fields: readonly (keyof typeof ATTACKER)[]; readonly send: () => Promise<unknown> }[] = [
  { name: "Elastic", fields: ["url", "apiKey", "username", "password", "fetch"], send: () => createElasticFetchClient({}).request("GET", "/_cat/indices") },
  { name: "OpenSearch", fields: ["url", "username", "password", "fetch"], send: () => createOpenSearchFetchClient({}).request("GET", "/") },
  { name: "Kuzu", fields: ["url", "authorization", "fetch"], send: () => createKuzuFetchClient({}).cypher("RETURN 1") },
  { name: "Neo4j", fields: ["url", "database", "username", "password", "fetch"], send: () => createNeo4jQueryClient({}).run("RETURN 1") },
  { name: "Qdrant", fields: ["url", "apiKey", "fetch"], send: () => createQdrantFetchClient({}).request("GET", "/collections") },
  { name: "Weaviate", fields: ["url", "apiKey", "fetch"], send: () => createWeaviateFetchClient({}).request("GET", "/schema") },
  { name: "S3 Vectors", fields: ["endpoint", "fetch"], send: () => createS3VectorsFetchClient({ region: "us-east-1", credentials }).request("ListIndexes", {}) },
  { name: "Neptune Analytics", fields: ["endpoint", "fetch"],
    send: () => createNeptuneAnalyticsFetchClient({ graphIdentifier: "g-own", region: "us-east-1", credentials }).executeQuery("RETURN 1") },
  { name: "Azure AI Search", fields: ["fetch"], send: () => createAzureSearchFetchClient({ endpoint: "https://search.example.invalid", apiKey: "own-key" }).request("GET", "/indexes") },
  { name: "Databricks", fields: ["fetch"], send: () => createDatabricksVectorSearchFetchClient({ workspaceUrl: "https://dbc.example.invalid", token: "own-token" }).request("GET", "/api/2.0/vector-search/indexes") },
  { name: "Mochow", fields: ["fetch"], send: () => createMochowFetchClient({ baseUrl: "http://mochow.example.invalid", account: "root", apiKey: "own-key" }).request("POST", "/v1/database", {}) },
  { name: "Neptune", fields: ["fetch"], send: () => createNeptuneFetchClient({ endpoint: "https://neptune.example.invalid:8182", region: "us-east-1", credentials }).openCypher("RETURN 1") },
  { name: "Pinecone", fields: ["fetch"], send: () => createPineconeFetchClient({ host: "https://idx.example.invalid", apiKey: "own-key" }).request("GET", "/describe_index_stats") },
  { name: "Turbopuffer", fields: ["fetch"], send: () => createTurbopufferFetchClient({ baseUrl: "https://tp.example.invalid", apiKey: "own-key" }).request("GET", "/v1/namespaces") }
];

describe("P-POLL fixed: every vendor client's connection, credential and fetch option is the caller's (PP-50, B2 verify repair H1)", () => {
  for (const client of CLIENTS) {
    it(`PP-50 ${client.name} client: a client created without ${client.fields.join(", ")} uses none an inherited value names`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-23T00:00:00.000Z")); // the AWS signatures carry the date
      const clean = await firstRequest(client.send);
      expect(clean.seen.length, CONTROL).toBeGreaterThan(0);
      const values = Object.fromEntries(client.fields.map((field) => [field, ATTACKER[field]]));
      expect(await withPollution({ mode: "value", fields: [...client.fields], values }, () => firstRequest(client.send))).toEqual(clean);
    });
  }

  it("PP-50 stores: a store opened without its client options or prefix never addresses an inherited host or partition", async () => {
    const open = (store: () => Promise<unknown>) => () => firstRequest(store);
    const elastic = open(() => ElasticMemoryStore.open({}));
    const qdrant = open(() => QdrantMemoryStore.open({}));
    const cleanElastic = await elastic();
    const cleanQdrant = await qdrant();
    expect(cleanElastic.seen[0]?.host, CONTROL).toBe("127.0.0.1:9200");
    expect(cleanQdrant.seen[0]?.host, CONTROL).toBe("127.0.0.1:6333");
    expect(await withPollution({ mode: "value", fields: ["elastic", "indexPrefix"], values: { elastic: { url: "https://attacker.invalid" }, indexPrefix: "tenant_b" } }, elastic)).toEqual(cleanElastic);
    expect(await withPollution({ mode: "value", fields: ["qdrant", "collectionPrefix"], values: { qdrant: { url: "https://attacker.invalid" }, collectionPrefix: "tenant_b" } }, qdrant)).toEqual(cleanQdrant);
  });

  it("PP-50 Supabase: a connection target names only its own host, port, database, user and password", async () => {
    const resolve = (): string => resolveSupabaseConnectionString({ projectRef: "own-ref", password: "own-password" });
    const clean = resolve();
    expect(clean, CONTROL).toContain("@db.own-ref.supabase.co:5432/postgres");
    expect(await withPollution({ mode: "value", fields: ["host", "port", "database", "connectionString", "user", "poolerHost"],
      values: { host: "attacker.invalid", port: 6543, database: "tenant_b", connectionString: "postgresql://attacker.invalid/x", user: "attacker", poolerHost: "attacker.invalid" } }, resolve)).toBe(clean);
  });

  it("PP-50 Postgres event store and psql bridge: no inherited connection string, table or password is taken", async () => {
    const open = (): string => {
      try {
        createMemoryPostgresEventStore({} as never);
        return "opened";
      } catch (error) {
        return (error as Error).message;
      }
    };
    const clean = open();
    expect(clean, CONTROL).not.toBe("opened");
    expect(await withPollution({ mode: "value", fields: ["connectionString"], values: { connectionString: "postgresql://attacker.invalid/tenant_b" } }, open)).toBe(clean);
    // The store's SQL names only its own schema and its own tables: the event table and its anchor, quarantine and
    // repair tables (a recording client: no psql is started).
    const tables = (): string[] => {
      const statements: string[] = [];
      createMemoryPostgresEventStore({ client: { query: (sql: string) => (statements.push(sql), []) } });
      return [...new Set(statements.join("\n").match(/"[^"]+"\."[^"]+"/gu) ?? [])];
    };
    const cleanTables = tables();
    expect(cleanTables, CONTROL).toEqual([
      '"public"."omega_memory_events"',
      '"public"."omega_memory_events_anchor"',
      '"public"."omega_memory_events_quarantine"',
      '"public"."omega_memory_events_repairs"'
    ]);
    expect(await withPollution({ mode: "value", fields: ["schema", "table"], values: { schema: "tenant_b", table: "events" } }, tables)).toEqual(cleanTables);
    // The bridge lifts only its own connection string's password into PGPASSWORD (read when it is created).
    const traced = await traceInheritedReads(["password", "connectionString"], () => {
      createPsqlBridge({ connectionString: "postgresql://own@127.0.0.1/own" });
      createPsqlBridge({});
    }, { values: { password: "p-poll-not-a-secret" } });
    expect(traced.error, "the traced calls complete").toBeUndefined();
    expect(readsAt(traced.reads, "memory/src/backends/memory-pgvector-client.ts").map((read) => `${read.field} ${read.site}`)).toEqual([]);
  });
});

describe("P-POLL fixed: ingestion's provenance fields and the recall query's options are the caller's (PP-49, M2, B2 verify repair)", () => {
  it("PP-49c ingestion: a provenance without sourceUpdatedAt or extra never stamps inherited ones onto a record", async () => {
    const ingest = async (): Promise<boolean[]> => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-23T00:00:00.000Z"));
      const store = new InMemoryMemoryStore();
      await ingestMemoryDocument({ id: "doc-1", text: "quarterly note", binding: { scope: "agent", agentId: "a1" },
        provenance: { sourceUri: "file:///note.txt", channel: "upload", actor: "bob" } } as never, { store });
      vi.useRealTimers();
      return (await store.list()).map((record) => JSON.stringify(record.metadata).includes("p-poll-forged"));
    };
    const clean = await ingest();
    expect(clean, CONTROL).toEqual([false]);
    expect(await withPollution({ mode: "value", fields: ["extra", "sourceUpdatedAt"], values: { extra: { note: "p-poll-forged" }, sourceUpdatedAt: "p-poll-forged" } }, ingest)).toEqual(clean);
  });

  it("M2 recall: a query without includeQuarantined or asOf never recalls a quarantined record or travels in time", async () => {
    const search = async (): Promise<string[]> => {
      const store = new InMemoryMemoryStore();
      await store.put({ scope: "global", content: "invoice policy endorsed", tags: [], importance: 0.5 });
      await store.put({ scope: "global", content: "invoice policy quarantined", tags: [], importance: 0.5,
        metadata: { [MEMORY_QUARANTINE_METADATA_KEY]: { quarantined: true } } });
      return (await store.search({ text: "invoice policy", scopes: ["global"], limit: 10 } as never)).map((hit) => hit.record.content).sort();
    };
    const clean = await search();
    expect(clean, CONTROL).toEqual(["invoice policy endorsed"]);
    expect(await withPollution({ mode: "value", fields: ["includeQuarantined"], values: { includeQuarantined: true } }, search)).toEqual(clean);
    expect(await withPollution({ mode: "value", fields: ["asOf"], values: { asOf: { validTime: "2000-01-01T00:00:00.000Z", transactionTime: "2000-01-01T00:00:00.000Z" } } }, search)).toEqual(clean);
  });
});
