import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { awsCredentialsFromEnvironment, type AwsCredentials } from "./backends/aws-sigv4.js";
import { AzureAISearchMemoryStore, createAzureSearchFetchClient } from "./backends/memory-azure-ai-search.js";
import { DatabricksVectorSearchMemoryStore } from "./backends/memory-databricks-vector-search.js";
import { MochowMemoryStore } from "./backends/memory-mochow.js";
import { NeptuneAnalyticsMemoryStore } from "./backends/memory-neptune-analytics.js";
import { NeptuneMemoryStore } from "./backends/memory-neptune.js";
import { S3VectorsMemoryStore } from "./backends/memory-s3-vectors.js";
import { TurbopufferMemoryStore, createTurbopufferFetchClient, turbopufferVectorNamespace } from "./backends/memory-turbopuffer.js";
import { UpstashVectorMemoryStore, createUpstashVectorFetchClient } from "./backends/memory-upstash-vector.js";
import type { MemoryEmbedder } from "./embedding.js";
import {
  runMemoryStoreConformance,
  seedMemoryStoreExact,
  type MemoryStoreConformanceReport,
  type MemoryStoreConformanceSubject
} from "./memory-store-conformance.js";
import { InMemoryMemoryStore, type MemorySnapshotBundle, type MemoryStore, type MemoryStoreEmbeddingOptions } from "./stores/memory.js";
import { createForgeEmbedder } from "./testing/forge-embedder.js";

/**
 * LIVE CONFORMANCE FOR THE HOSTED MEMORY STORES.
 *
 * Nine hosted stores (Neptune, Neptune Analytics, Turbopuffer, Upstash Vector, Azure AI Search,
 * Databricks Vector Search, Vertex AI Vector Search, S3 Vectors and Mochow) pass the conformance kit
 * only against in-process fakes of their documented APIs. This module runs the SAME kit against the
 * real service when that store's documented variables are present, and reports `SKIPPED` — naming the
 * missing variable — when they are not. The fakes stay the default test path; nothing here runs
 * unless you call it.
 *
 * Evidence classes stay apart: a `PASS` here is a LIVE-PROVIDER result for one account on one day; the
 * fake-backed runs in each store's own test file remain `KIT-PASS(FAKE)`. The kit's `F-stored-perturb`
 * falsifier needs a raw write to the service's own storage, which no driver exposes, so a live run
 * leaves it out and says so in `notRun` rather than reporting a check that did not happen.
 *
 * A credential value is never printed, logged or written: the summary carries variable NAMES, store
 * ids, verdicts and arm names only, and any error text is scrubbed of every value read from the
 * environment before it is kept. The environment and the options are read as own data only: an
 * accessor is never invoked and an inherited value is never read.
 *
 * With credentials present, an unreachable or refusing service is a `FAIL`, never a skip: only absent
 * configuration is an honest skip.
 */

/** Result of one store's run. */
export type HostedLiveStatus = "PASS" | "FAIL" | "SKIPPED";

/** A store's outcome in the summary. Carries names and verdicts, never a credential value. */
export interface HostedLiveStoreResult {
  readonly store: string;
  readonly status: HostedLiveStatus;
  /** Why the store was skipped or failed, with every environment value scrubbed. */
  readonly reason?: string;
  /** SKIPPED for configuration: the variable names that were absent (`A|B` means either). */
  readonly missing?: readonly string[];
  /** The kit's verdict when the kit ran. */
  readonly verdict?: MemoryStoreConformanceReport["verdict"];
  /** The kit's reasons for a `FAIL` verdict. */
  readonly reasons?: readonly string[];
  /** Names of the kit arms that ran, with whether each held. */
  readonly arms?: readonly { readonly arm: string; readonly ok: boolean }[];
  /** Kit checks a live run cannot perform (names only). */
  readonly notRun?: readonly string[];
  /** The scrubbed message when the run threw. */
  readonly error?: string;
  readonly durationMs?: number;
}

/** The value-free summary one run writes. */
export interface HostedLiveConformanceSummary {
  readonly schema: "omega.memory.hosted-live-conformance/1";
  /** `live-provider` when at least one store ran; `not-run` when every store skipped. */
  readonly evidence: "live-provider" | "not-run";
  readonly runId: string;
  readonly stores: readonly HostedLiveStoreResult[];
  readonly counts: { readonly PASS: number; readonly FAIL: number; readonly SKIPPED: number };
}

/** Reads one variable as own data; an empty string counts as absent. */
export type HostedLiveEnvReader = (name: string) => string | undefined;

/** What a spec's `open` receives. */
export interface HostedLiveOpenContext {
  readonly read: HostedLiveEnvReader;
  /** A letters, digits and underscores token, unique to this run, for naming what the run creates. */
  readonly runId: string;
  /** How many stores the kit opens in one run. */
  readonly storesNeeded: number;
  /** A transport factory for this store supplied by the caller (a fake, in tests); omitted for a live run. */
  readonly connect?: () => unknown;
}

/** What a spec returns: how to build, and clean up, the stores the kit asks for. */
export interface HostedLiveSubjectBuilder {
  readonly embedder: MemoryEmbedder;
  create(legs: MemoryStoreEmbeddingOptions, bundle: MemorySnapshotBundle, index: number): Promise<MemoryStore>;
  dispose(store: MemoryStore): Promise<void>;
}

/** One hosted store: what it needs, and how to open it. */
export interface HostedLiveStoreSpec {
  readonly id: string;
  /** What the owner must supply: the account and the resource, in a sentence. */
  readonly account: string;
  /** Each entry is one required setting; `["A", "B"]` means A or B. */
  readonly required: readonly (readonly string[])[];
  /** Variables that refine a run but are not needed. */
  readonly optional?: readonly string[];
  /** For dedicated-slot stores: how many slots the variables list, or why the run cannot proceed. */
  slots?(read: HostedLiveEnvReader): number;
  /** Open the builder. Called only when every required variable is present. */
  open(context: HostedLiveOpenContext): Promise<HostedLiveSubjectBuilder> | HostedLiveSubjectBuilder;
}

/** Options for {@link runHostedLiveConformance}. Read as own data. */
export interface HostedLiveConformanceOptions {
  /** The environment to read. Default: `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Store ids to run, in order. Default: every spec. */
  readonly stores?: readonly string[];
  /** The specs to use. Default: {@link hostedLiveStoreSpecs}. */
  readonly specs?: readonly HostedLiveStoreSpec[];
  /** Transport factories by store id, for running the runner against fakes. */
  readonly connect?: Readonly<Record<string, () => unknown>>;
  /** Overrides the run id. */
  readonly runId?: string;
}

function ownValue(holder: unknown, key: string): unknown {
  if (typeof holder !== "object" || holder === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(holder, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

function envReader(env: unknown): HostedLiveEnvReader {
  return (name) => {
    const value = ownValue(env, name);
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
}

function firstOf(read: HostedLiveEnvReader, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = read(name);
    if (value !== undefined) return value;
  }
  return undefined;
}

function missingNames(spec: HostedLiveStoreSpec, read: HostedLiveEnvReader): string[] {
  return spec.required.filter((names) => firstOf(read, names) === undefined).map((names) => names.join("|"));
}

function list(value: string | undefined): string[] {
  return (value ?? "").split(",").map((part) => part.trim()).filter((part) => part.length > 0);
}

function describeNames(spec: HostedLiveStoreSpec): string[] {
  return [...spec.required.flatMap((names) => names), ...(spec.optional ?? [])];
}

const FORGE_DIMENSIONS = 32;
const EMBEDDER = (): MemoryEmbedder => createForgeEmbedder(FORGE_DIMENSIONS);

/** Wait until the service shows every seeded record: hosted indexes are eventually consistent and the kit reads at once. */
async function settle(store: MemoryStore, bundle: MemorySnapshotBundle): Promise<void> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const listed = await store.list();
    if (listed.length >= bundle.records.length) return;
    if (Date.now() > deadline) throw new Error(`the service never showed all ${bundle.records.length} seeded records within 90s (saw ${listed.length})`);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_000));
  }
}

async function seedAndSettle(store: MemoryStore, bundle: MemorySnapshotBundle): Promise<void> {
  await seedMemoryStoreExact(store, bundle);
  const indexed = store as MemoryStore & { indexVectors?: () => Promise<number> };
  await indexed.indexVectors?.();
  await settle(store, bundle);
}

async function closeStore(store: MemoryStore): Promise<void> {
  await (store as MemoryStore & { close?: () => Promise<void> }).close?.();
}

/** Remove every record a store holds, through its own API, so vectors go with them. */
async function emptyStore(store: MemoryStore): Promise<void> {
  for (const record of await store.list()) await store.delete(record.id);
}

function awsFrom(read: HostedLiveEnvReader): AwsCredentials | undefined {
  const picked: Record<string, string> = {};
  for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]) {
    const value = read(name);
    if (value !== undefined) picked[name] = value;
  }
  return awsCredentialsFromEnvironment(picked);
}

const AWS_REQUIRED = [["AWS_ACCESS_KEY_ID"], ["AWS_SECRET_ACCESS_KEY"]] as const;
const AWS_ACCOUNT = "an AWS account whose credentials (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, optional AWS_SESSION_TOKEN) may";

/** A builder for a store that keeps its data under a per-store name the run makes up and removes. */
function namedBuilder<T extends { close?(): Promise<void> }>(options: {
  readonly embedder: MemoryEmbedder;
  readonly runId: string;
  readonly open: (legs: MemoryStoreEmbeddingOptions, name: string) => Promise<MemoryStore & T>;
  readonly remove: (name: string, store: MemoryStore & T) => Promise<void>;
}): HostedLiveSubjectBuilder {
  const names = new Map<MemoryStore, string>();
  return {
    embedder: options.embedder,
    async create(legs, bundle, index) {
      const name = `${options.runId}_${index}`;
      const store = await options.open({ embedder: options.embedder, ...legs }, name);
      names.set(store, name);
      await seedAndSettle(store, bundle);
      return store;
    },
    async dispose(store) {
      const name = names.get(store);
      if (name === undefined) return;
      try {
        await options.remove(name, store as MemoryStore & T);
      } finally {
        await closeStore(store);
      }
    }
  };
}

/** A builder for a store whose indexes or tables must already exist: each store the kit opens takes one dedicated slot, emptied afterwards. */
function slotBuilder(options: {
  readonly embedder: MemoryEmbedder;
  readonly slots: number;
  readonly open: (legs: MemoryStoreEmbeddingOptions, slot: number) => Promise<MemoryStore>;
  readonly allowClear: boolean;
}): HostedLiveSubjectBuilder {
  void options.slots;
  return {
    embedder: options.embedder,
    async create(legs, bundle, index) {
      const store = await options.open({ embedder: options.embedder, ...legs }, index);
      const existing = await store.list();
      if (existing.length > 0) {
        if (!options.allowClear) {
          await closeStore(store);
          throw new Error(
            `dedicated slot ${index + 1} already holds ${existing.length} record(s); this run would erase them. Empty it, or set OMEGA_LIVE_CONFORMANCE_ALLOW_CLEAR=1 for slots that are test data only`
          );
        }
        await emptyStore(store);
      }
      await seedAndSettle(store, bundle);
      return store;
    },
    async dispose(store) {
      try {
        await emptyStore(store);
      } finally {
        await closeStore(store);
      }
    }
  };
}

/** The eight hosted stores that live in this package, in report order. */
export function hostedLiveStoreSpecs(): readonly HostedLiveStoreSpec[] {
  return [
    {
      id: "neptune",
      account: `${AWS_ACCOUNT} query one existing Amazon Neptune Database cluster (reachable from where this runs, usually from inside its VPC) with IAM auth; the run writes only nodes under its own partition and deletes them`,
      required: [["OMEGA_TEST_NEPTUNE_ENDPOINT"], ["OMEGA_TEST_NEPTUNE_REGION", "AWS_REGION"], ...AWS_REQUIRED],
      open(ctx) {
        const credentials = awsFrom(ctx.read)!;
        const endpoint = ctx.read("OMEGA_TEST_NEPTUNE_ENDPOINT")!;
        const region = firstOf(ctx.read, ["OMEGA_TEST_NEPTUNE_REGION", "AWS_REGION"])!;
        const client = ctx.connect !== undefined ? undefined : { neptune: { endpoint, region, credentials } };
        return namedBuilder({
          embedder: EMBEDDER(),
          runId: ctx.runId,
          open: (legs, partition) => NeptuneMemoryStore.open({ ...legs, partition, ...(client ?? { client: ctx.connect!() as never }) }),
          remove: async (partition, store) => {
            const transport = (store as unknown as { client: { openCypher(q: string, p: Record<string, unknown>): Promise<unknown> } }).client;
            await transport.openCypher("MATCH (n:OmegaMemoryRecord {partition: $partition}) DETACH DELETE n", { partition });
            await transport.openCypher("MATCH (v:OmegaMemoryVector {partition: $partition}) DETACH DELETE v", { partition });
          }
        });
      }
    },
    {
      id: "neptune-analytics",
      account: `${AWS_ACCOUNT} query one existing Amazon Neptune Analytics graph; the run writes only nodes under its own partition and deletes them. Set OMEGA_TEST_NEPTUNE_GRAPH_DIMENSION to the graph's vector dimension to also exercise the ANN procedures`,
      required: [["OMEGA_TEST_NEPTUNE_GRAPH_ID"], ["OMEGA_TEST_NEPTUNE_GRAPH_REGION", "AWS_REGION"], ...AWS_REQUIRED],
      optional: ["OMEGA_TEST_NEPTUNE_GRAPH_DIMENSION", "AWS_SESSION_TOKEN"],
      open(ctx) {
        const credentials = awsFrom(ctx.read)!;
        const graphIdentifier = ctx.read("OMEGA_TEST_NEPTUNE_GRAPH_ID")!;
        const region = firstOf(ctx.read, ["OMEGA_TEST_NEPTUNE_GRAPH_REGION", "AWS_REGION"])!;
        const dimension = Number(ctx.read("OMEGA_TEST_NEPTUNE_GRAPH_DIMENSION") ?? "0");
        const ann = Number.isInteger(dimension) && dimension > 0;
        const embedder = ann ? createForgeEmbedder(dimension) : EMBEDDER();
        return namedBuilder({
          embedder,
          runId: ctx.runId,
          open: (legs, partition) =>
            NeptuneAnalyticsMemoryStore.open({
              ...legs,
              partition,
              ...(ctx.connect !== undefined ? { client: ctx.connect() as never } : { neptuneAnalytics: { graphIdentifier, region, credentials } }),
              ...(ann ? { retrievalMode: "ann" as const, vectorDimensions: dimension } : {})
            }),
          remove: async (partition, store) => {
            const transport = (store as unknown as { client: { executeQuery(q: string, p: Record<string, unknown>): Promise<unknown> } }).client;
            await transport.executeQuery("MATCH (n:OmegaMemoryRecord {partition: $partition}) DETACH DELETE n", { partition });
            await transport.executeQuery("MATCH (v:OmegaMemoryVector {partition: $partition}) DETACH DELETE v", { partition });
          }
        });
      }
    },
    {
      id: "turbopuffer",
      account: "a Turbopuffer account with an API key for one region; the run writes only two namespaces per store under its own prefix and deletes them",
      required: [["OMEGA_TEST_TURBOPUFFER_URL", "TURBOPUFFER_URL"], ["OMEGA_TEST_TURBOPUFFER_API_KEY", "TURBOPUFFER_API_KEY"]],
      open(ctx) {
        const baseUrl = firstOf(ctx.read, ["OMEGA_TEST_TURBOPUFFER_URL", "TURBOPUFFER_URL"])!;
        const apiKey = firstOf(ctx.read, ["OMEGA_TEST_TURBOPUFFER_API_KEY", "TURBOPUFFER_API_KEY"])!;
        const embedder = EMBEDDER();
        const clients = new Map<MemoryStore, { request(method: string, path: string): Promise<unknown> }>();
        return namedBuilder({
          embedder,
          runId: ctx.runId,
          open: async (legs, prefix) => {
            const client = (ctx.connect !== undefined ? ctx.connect() : createTurbopufferFetchClient({ baseUrl, apiKey })) as { request(method: string, path: string): Promise<unknown> };
            const store = await TurbopufferMemoryStore.open({ ...legs, namespacePrefix: prefix, client: client as never });
            clients.set(store, client);
            return store;
          },
          remove: async (prefix, store) => {
            const client = clients.get(store)!;
            await client.request("DELETE", `/v2/namespaces/${prefix}_records`).catch(() => undefined);
            await client.request("DELETE", `/v2/namespaces/${turbopufferVectorNamespace(prefix, embedder.id ?? "unknown")}`).catch(() => undefined);
          }
        });
      }
    },
    {
      id: "upstash-vector",
      account: "an Upstash Vector index (any region; dimension need not be set up front for the namespaces the run makes) with its REST URL and token; the run writes two namespaces per store under its own prefix and deletes them",
      required: [["UPSTASH_VECTOR_REST_URL", "OMEGA_TEST_UPSTASH_VECTOR_URL"], ["UPSTASH_VECTOR_REST_TOKEN", "OMEGA_TEST_UPSTASH_VECTOR_TOKEN"]],
      open(ctx) {
        const url = firstOf(ctx.read, ["UPSTASH_VECTOR_REST_URL", "OMEGA_TEST_UPSTASH_VECTOR_URL"])!;
        const token = firstOf(ctx.read, ["UPSTASH_VECTOR_REST_TOKEN", "OMEGA_TEST_UPSTASH_VECTOR_TOKEN"])!;
        const clients = new Map<MemoryStore, { request(method: string, path: string): Promise<unknown> }>();
        return namedBuilder({
          embedder: EMBEDDER(),
          runId: ctx.runId,
          open: async (legs, prefix) => {
            const client = (ctx.connect !== undefined ? ctx.connect() : createUpstashVectorFetchClient({ url, token })) as { request(method: string, path: string): Promise<unknown> };
            const store = await UpstashVectorMemoryStore.open({ ...legs, namespacePrefix: prefix, client: client as never });
            clients.set(store, client);
            return store;
          },
          remove: async (prefix, store) => {
            const client = clients.get(store)!;
            for (const namespace of [`${prefix}_records`, `${prefix}_vectors`]) await client.request("DELETE", `/delete-namespace/${namespace}`).catch(() => undefined);
          }
        });
      }
    },
    {
      id: "azure-ai-search",
      account: "an Azure AI Search service with an ADMIN API key on a tier that allows at least two indexes per store the kit opens (the free tier's three-index limit is too small); the run creates two indexes per store under its own prefix and deletes them",
      required: [["OMEGA_TEST_AZURE_SEARCH_ENDPOINT"], ["OMEGA_TEST_AZURE_SEARCH_API_KEY"]],
      open(ctx) {
        const azure = { endpoint: ctx.read("OMEGA_TEST_AZURE_SEARCH_ENDPOINT")!, apiKey: ctx.read("OMEGA_TEST_AZURE_SEARCH_API_KEY")! };
        const clients = new Map<MemoryStore, { request(method: string, path: string): Promise<unknown> }>();
        return namedBuilder({
          embedder: EMBEDDER(),
          runId: ctx.runId,
          open: async (legs, name) => {
            const prefix = `omega-live-${name.toLowerCase().replace(/_/g, "-")}`;
            const client = (ctx.connect !== undefined ? ctx.connect() : createAzureSearchFetchClient(azure)) as { request(method: string, path: string): Promise<unknown> };
            const store = await AzureAISearchMemoryStore.open({ ...legs, indexPrefix: prefix, client: client as never });
            clients.set(store, client);
            azurePrefixes.set(store, prefix);
            return store;
          },
          remove: async (_name, store) => {
            const client = clients.get(store)!;
            for (const suffix of ["-records", "-vectors"]) await client.request("DELETE", `/indexes('${azurePrefixes.get(store)}${suffix}')`).catch(() => undefined);
          }
        });
      }
    },
    {
      id: "databricks-vector-search",
      account: "a Databricks workspace with a personal access token and a Vector Search endpoint holding several DIRECT_ACCESS index pairs (primary key id; the records index and the vectors index of the embedding width 32) that are TEST DATA ONLY — the run needs one pair per store the kit opens and empties every pair it uses",
      required: [["OMEGA_TEST_DATABRICKS_URL"], ["OMEGA_TEST_DATABRICKS_TOKEN", "DATABRICKS_TOKEN"], ["OMEGA_TEST_DATABRICKS_RECORDS_INDEX"], ["OMEGA_TEST_DATABRICKS_VECTORS_INDEX"]],
      optional: ["OMEGA_LIVE_CONFORMANCE_ALLOW_CLEAR"],
      slots: (read) => Math.min(list(read("OMEGA_TEST_DATABRICKS_RECORDS_INDEX")).length, list(read("OMEGA_TEST_DATABRICKS_VECTORS_INDEX")).length),
      open(ctx) {
        const records = list(ctx.read("OMEGA_TEST_DATABRICKS_RECORDS_INDEX"));
        const vectors = list(ctx.read("OMEGA_TEST_DATABRICKS_VECTORS_INDEX"));
        const workspaceUrl = ctx.read("OMEGA_TEST_DATABRICKS_URL")!;
        const token = firstOf(ctx.read, ["OMEGA_TEST_DATABRICKS_TOKEN", "DATABRICKS_TOKEN"])!;
        return slotBuilder({
          embedder: EMBEDDER(),
          slots: records.length,
          allowClear: ctx.read("OMEGA_LIVE_CONFORMANCE_ALLOW_CLEAR") === "1",
          open: (legs, slot) =>
            DatabricksVectorSearchMemoryStore.open({
              ...legs,
              recordsIndex: records[slot]!,
              vectorsIndex: vectors[slot]!,
              ...(ctx.connect !== undefined ? { client: ctx.connect() as never } : { databricks: { workspaceUrl, token } })
            })
        });
      }
    },
    {
      id: "s3-vectors",
      account: `${AWS_ACCOUNT} read and write vectors in one S3 vector bucket holding several index pairs named <prefix>-records and <prefix>-vectors (float32, vectors index of dimension 32, non-filterable metadata keys 'record' and 'exact') that are TEST DATA ONLY — one prefix per store the kit opens, each emptied by the run`,
      required: [["OMEGA_TEST_S3VECTORS_BUCKET"], ["OMEGA_TEST_S3VECTORS_REGION", "AWS_REGION"], ["OMEGA_TEST_S3VECTORS_PREFIX"], ...AWS_REQUIRED],
      optional: ["OMEGA_LIVE_CONFORMANCE_ALLOW_CLEAR", "AWS_SESSION_TOKEN"],
      slots: (read) => list(read("OMEGA_TEST_S3VECTORS_PREFIX")).length,
      open(ctx) {
        const prefixes = list(ctx.read("OMEGA_TEST_S3VECTORS_PREFIX"));
        const credentials = awsFrom(ctx.read)!;
        const region = firstOf(ctx.read, ["OMEGA_TEST_S3VECTORS_REGION", "AWS_REGION"])!;
        const vectorBucketName = ctx.read("OMEGA_TEST_S3VECTORS_BUCKET")!;
        return slotBuilder({
          embedder: EMBEDDER(),
          slots: prefixes.length,
          allowClear: ctx.read("OMEGA_LIVE_CONFORMANCE_ALLOW_CLEAR") === "1",
          open: (legs, slot) =>
            S3VectorsMemoryStore.open({
              ...legs,
              vectorBucketName,
              indexPrefix: prefixes[slot]!,
              ...(ctx.connect !== undefined ? { client: ctx.connect() as never } : { s3Vectors: { region, credentials } })
            })
        });
      }
    },
    {
      id: "mochow",
      account: "a Baidu VectorDB (Mochow) instance with its URL, account and API key, and one database holding several table pairs named <prefix>_records and <prefix>_vectors (vector field of dimension 32) that are TEST DATA ONLY — one prefix per store the kit opens, each emptied by the run",
      required: [["OMEGA_TEST_MOCHOW_URL"], ["OMEGA_TEST_MOCHOW_ACCOUNT"], ["OMEGA_TEST_MOCHOW_API_KEY"], ["OMEGA_TEST_MOCHOW_DATABASE"], ["OMEGA_TEST_MOCHOW_PREFIX"]],
      optional: ["OMEGA_LIVE_CONFORMANCE_ALLOW_CLEAR"],
      slots: (read) => list(read("OMEGA_TEST_MOCHOW_PREFIX")).length,
      open(ctx) {
        const prefixes = list(ctx.read("OMEGA_TEST_MOCHOW_PREFIX"));
        const mochow = { baseUrl: ctx.read("OMEGA_TEST_MOCHOW_URL")!, account: ctx.read("OMEGA_TEST_MOCHOW_ACCOUNT")!, apiKey: ctx.read("OMEGA_TEST_MOCHOW_API_KEY")! };
        const database = ctx.read("OMEGA_TEST_MOCHOW_DATABASE")!;
        return slotBuilder({
          embedder: EMBEDDER(),
          slots: prefixes.length,
          allowClear: ctx.read("OMEGA_LIVE_CONFORMANCE_ALLOW_CLEAR") === "1",
          open: (legs, slot) =>
            MochowMemoryStore.open({
              ...legs,
              database,
              tablePrefix: prefixes[slot]!,
              ...(ctx.connect !== undefined ? { client: ctx.connect() as never } : { mochow })
            })
        });
      }
    }
  ];
}

const azurePrefixes = new WeakMap<MemoryStore, string>();

/** One row per store: what a live run needs. Names only, so it is safe to print. */
export function describeHostedLiveRequirements(specs: readonly HostedLiveStoreSpec[] = hostedLiveStoreSpecs()): readonly { store: string; account: string; variables: readonly string[] }[] {
  return specs.map((spec) => ({ store: spec.id, account: spec.account, variables: describeNames(spec) }));
}

let kitStoreCount: number | undefined;

/** How many stores the kit opens in one run, measured once against the in-process reference. */
export async function hostedLiveKitStoreCount(): Promise<number> {
  if (kitStoreCount !== undefined) return kitStoreCount;
  let opened = 0;
  const embedder = EMBEDDER();
  await runMemoryStoreConformance(
    {
      name: "count",
      legs: "options",
      create: async (legs, bundle) => {
        opened += 1;
        const store = new InMemoryMemoryStore(legs);
        await seedMemoryStoreExact(store, bundle);
        return store;
      }
    },
    { embedder, graph: true, lexical: true }
  );
  kitStoreCount = opened;
  return opened;
}

function scrubber(read: HostedLiveEnvReader, specs: readonly HostedLiveStoreSpec[]): (text: string) => string {
  const secrets = new Set<string>();
  for (const spec of specs) for (const name of describeNames(spec)) {
    const value = read(name);
    if (value !== undefined && value.length >= 4) secrets.add(value);
  }
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  return (text) => ordered.reduce((out, secret) => out.split(secret).join("[redacted]"), text);
}

/**
 * Run the conformance kit against each hosted store whose variables are present. Never throws for a
 * store: a store that cannot run is `SKIPPED` (configuration absent) or `FAIL` (configuration present,
 * run did not hold), and the rest still run.
 */
export async function runHostedLiveConformance(options: HostedLiveConformanceOptions = {}): Promise<HostedLiveConformanceSummary> {
  const read = envReader(ownValue(options, "env") ?? process.env);
  const specs = (ownValue(options, "specs") as readonly HostedLiveStoreSpec[] | undefined) ?? hostedLiveStoreSpecs();
  const wanted = ownValue(options, "stores") as readonly string[] | undefined;
  const connect = ownValue(options, "connect");
  const runId = (ownValue(options, "runId") as string | undefined) ?? `live${randomUUID().replace(/-/g, "")}`;
  const chosen = wanted === undefined ? specs : wanted.map((id) => specs.find((spec) => spec.id === id)).filter((spec): spec is HostedLiveStoreSpec => spec !== undefined);
  const scrub = scrubber(read, specs);
  const results: HostedLiveStoreResult[] = [];
  for (const spec of chosen) {
    const started = Date.now();
    const missing = missingNames(spec, read);
    if (missing.length > 0) {
      results.push({ store: spec.id, status: "SKIPPED", missing, reason: `not configured: set ${missing.join(", ")}` });
      continue;
    }
    const storesNeeded = await hostedLiveKitStoreCount();
    const slots = spec.slots?.(read);
    if (slots !== undefined && slots < storesNeeded) {
      results.push({ store: spec.id, status: "SKIPPED", reason: `needs ${storesNeeded} dedicated index pairs, found ${slots}: list ${storesNeeded} comma-separated test-only entries in the slot variables` });
      continue;
    }
    const factory = ownValue(connect, spec.id) as (() => unknown) | undefined;
    const disposed: MemoryStore[] = [];
    try {
      const builder = await spec.open({ read, runId: `${runId}_${spec.id.replace(/-/g, "")}`, storesNeeded, ...(factory !== undefined ? { connect: factory } : {}) });
      let index = 0;
      const subject: MemoryStoreConformanceSubject = {
        name: `${spec.id}-live`,
        legs: "options",
        create: async (legs, bundle) => {
          const store = await builder.create(legs, bundle, index);
          index += 1;
          disposed.push(store);
          return store;
        },
        dispose: async (store) => {
          await builder.dispose(store);
          disposed.splice(disposed.indexOf(store), 1);
        }
      };
      const report = await runMemoryStoreConformance(subject, { embedder: builder.embedder, graph: true, lexical: true });
      for (const leftover of [...disposed]) await builder.dispose(leftover).catch(() => undefined);
      results.push({
        store: spec.id,
        status: report.verdict === "FAIL" ? "FAIL" : "PASS",
        verdict: report.verdict,
        ...(report.verdict === "FAIL" ? { reasons: report.reasons.map(scrub) } : {}),
        arms: report.arms.map((arm) => ({ arm: arm.arm, ok: arm.ok })),
        notRun: ["F-stored-perturb"],
        durationMs: Date.now() - started
      });
    } catch (error) {
      results.push({ store: spec.id, status: "FAIL", error: scrub(error instanceof Error ? error.message : String(error)), durationMs: Date.now() - started });
    }
  }
  const counts = { PASS: 0, FAIL: 0, SKIPPED: 0 };
  for (const result of results) counts[result.status] += 1;
  return { schema: "omega.memory.hosted-live-conformance/1", evidence: counts.PASS + counts.FAIL > 0 ? "live-provider" : "not-run", runId, stores: results, counts };
}

/** Options for {@link runHostedLiveConformanceCommand}. */
export interface HostedLiveCommandOptions extends HostedLiveConformanceOptions {
  /** Where progress lines go. Default: stdout. */
  readonly log?: (line: string) => void;
}

/**
 * The one command: `--out <file>` (default `.omega/memory-hosted-live-conformance/summary.json`),
 * `--store <id>` (repeatable). Writes the value-free JSON summary and returns the exit code: 0 when no
 * store failed (skips included), 1 when one did.
 */
export async function runHostedLiveConformanceCommand(argv: readonly string[], options: HostedLiveCommandOptions = {}): Promise<number> {
  const log = (ownValue(options, "log") as ((line: string) => void) | undefined) ?? ((line: string) => process.stdout.write(`${line}\n`));
  let out = ".omega/memory-hosted-live-conformance/summary.json";
  const stores: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out" && argv[i + 1] !== undefined) out = argv[(i += 1)]!;
    else if (argv[i] === "--store" && argv[i + 1] !== undefined) stores.push(argv[(i += 1)]!);
  }
  const forwarded: { -readonly [K in keyof HostedLiveConformanceOptions]?: Exclude<HostedLiveConformanceOptions[K], undefined> } = {};
  for (const key of ["env", "specs", "connect", "runId"] as const) {
    const value = ownValue(options, key);
    if (value !== undefined) Object.defineProperty(forwarded, key, { value, enumerable: true, writable: true, configurable: true });
  }
  if (stores.length > 0) forwarded.stores = stores;
  const summary = await runHostedLiveConformance(forwarded);
  const path = resolve(out);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(summary, null, 2)}\n`);
  for (const row of summary.stores) log(`${row.status.padEnd(7)} ${row.store}${row.reason !== undefined ? ` — ${row.reason}` : ""}${row.error !== undefined ? ` — ${row.error}` : ""}`);
  log(`PASS ${summary.counts.PASS}  FAIL ${summary.counts.FAIL}  SKIPPED ${summary.counts.SKIPPED}  summary: ${path}`);
  return summary.counts.FAIL > 0 ? 1 : 0;
}
