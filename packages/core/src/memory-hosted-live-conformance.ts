import {
  describeHostedLiveRequirements,
  hostedLiveStoreSpecs,
  runHostedLiveConformance,
  runHostedLiveConformanceCommand,
  type HostedLiveCommandOptions,
  type HostedLiveConformanceOptions,
  type HostedLiveConformanceSummary,
  type HostedLiveStoreSpec
} from "@omega/memory";
import { seedMemoryStoreExact } from "@omega/memory/conformance";
import type { MemoryStore } from "@omega/memory/stores";
import { createVertexVectorSearchFetchTransport } from "./memory-vertex-vector-search-client.js";
import {
  VertexVectorSearchMemoryStore,
  vertexVectorSearchDatapointId,
  vertexVectorSearchVectorDatapointId,
  type VertexVectorSearchTransport
} from "./memory-vertex-vector-search.js";
import { createForgeEmbedder } from "./runtime-tool-forge.js";
import { VERTEX_CREDENTIAL_ENV_KEYS } from "./vertex-credentials.js";

/**
 * Live conformance for all nine hosted memory stores: the eight in `@omega/memory` plus Vertex AI
 * Vector Search, whose driver lives in this package. See `@omega/memory`'s
 * `runHostedLiveConformance` for the evidence rules: each store runs the conformance kit against the
 * real service when its variables are present, reports `SKIPPED` naming the missing variable when
 * not, and the summary never carries a credential value. The fake-backed tests stay the default.
 */

const REMOVE_CHUNK = 100;

/** The Vertex AI Vector Search spec. Its stores share one deployed index under a per-store datapoint prefix the run removes. */
export function vertexVectorSearchLiveSpec(): HostedLiveStoreSpec {
  return {
    id: "vertex-vector-search",
    account:
      "a Google Cloud project with one DEPLOYED Vertex AI Vector Search index on a public endpoint (stream updates, dimension equal to OMEGA_TEST_VVS_DIMS, default 32; a deployed index bills per node-hour) and a service-account key file that may upsert, remove and read datapoints; the run writes only datapoints under its own prefix and removes them",
    required: [
      ["OMEGA_TEST_VVS_INDEX"],
      ["OMEGA_TEST_VVS_ENDPOINT"],
      ["OMEGA_TEST_VVS_DEPLOYED_ID"],
      ["OMEGA_TEST_VVS_PUBLIC_DOMAIN"],
      [...VERTEX_CREDENTIAL_ENV_KEYS]
    ],
    optional: ["OMEGA_TEST_VVS_DIMS"],
    open(ctx) {
      const index = ctx.read("OMEGA_TEST_VVS_INDEX")!;
      const endpoint = ctx.read("OMEGA_TEST_VVS_ENDPOINT")!;
      const deployed = ctx.read("OMEGA_TEST_VVS_DEPLOYED_ID")!;
      const domain = ctx.read("OMEGA_TEST_VVS_PUBLIC_DOMAIN")!;
      const dimsRaw = Number(ctx.read("OMEGA_TEST_VVS_DIMS") ?? "32");
      const dims = Number.isInteger(dimsRaw) && dimsRaw > 0 ? dimsRaw : 32;
      let credentials: string | undefined;
      for (const name of VERTEX_CREDENTIAL_ENV_KEYS) credentials ??= ctx.read(name);
      const transport = (ctx.connect !== undefined ? ctx.connect() : createVertexVectorSearchFetchTransport({ serviceAccountPath: credentials! })) as VertexVectorSearchTransport;
      const embedder = createForgeEmbedder(dims);
      const region = /\/locations\/([^/]+)\//.exec(index)?.[1];
      const prefixes = new Map<MemoryStore, string>();
      return {
        embedder,
        async create(legs, bundle, n) {
          const datapointPrefix = `${ctx.runId}_${n}`;
          const store = await VertexVectorSearchMemoryStore.open({
            embedder,
            ...legs,
            indexName: index,
            endpointName: endpoint,
            deployedIndexId: deployed,
            queryBaseUrl: `https://${domain}`,
            vectorDimensions: dims,
            datapointPrefix,
            transport
          });
          prefixes.set(store, datapointPrefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          const deadline = Date.now() + 90_000;
          while ((await store.list()).length < bundle.records.length) {
            if (Date.now() > deadline) throw new Error(`the index never showed all ${bundle.records.length} seeded records within 90s`);
            await new Promise((resolveDelay) => setTimeout(resolveDelay, 2_000));
          }
          return store;
        },
        async dispose(store) {
          const prefix = prefixes.get(store);
          if (prefix === undefined || region === undefined) return;
          const ids = [vertexVectorSearchDatapointId(prefix, "manifest", "")];
          for (const record of await store.list()) {
            ids.push(vertexVectorSearchDatapointId(prefix, "record", record.id));
            ids.push(vertexVectorSearchVectorDatapointId(prefix, embedder.id ?? "unknown", record.id));
          }
          for (let at = 0; at < ids.length; at += REMOVE_CHUNK) {
            await transport.request("POST", `https://${region}-aiplatform.googleapis.com/v1/${index}:removeDatapoints`, { datapointIds: ids.slice(at, at + REMOVE_CHUNK) });
          }
        }
      };
    }
  };
}

/** The nine hosted stores' specs: the eight in `@omega/memory`, then Vertex AI Vector Search. */
export function allHostedLiveStoreSpecs(): readonly HostedLiveStoreSpec[] {
  return [...hostedLiveStoreSpecs(), vertexVectorSearchLiveSpec()];
}

/** What a live run of each of the nine stores needs: the account, the resource and the variable names. */
export function describeAllHostedLiveRequirements(): ReturnType<typeof describeHostedLiveRequirements> {
  return describeHostedLiveRequirements(allHostedLiveStoreSpecs());
}

/** Run the conformance kit live against each of the nine stores whose variables are present. */
export function runAllHostedLiveConformance(options: HostedLiveConformanceOptions = {}): Promise<HostedLiveConformanceSummary> {
  return runHostedLiveConformance({ ...pickOwn(options), specs: allHostedLiveStoreSpecs() });
}

/** The single command for all nine stores: writes the value-free JSON summary and returns the exit code. */
export function runAllHostedLiveConformanceCommand(argv: readonly string[], options: HostedLiveCommandOptions = {}): Promise<number> {
  return runHostedLiveConformanceCommand(argv, { ...pickOwn(options), specs: allHostedLiveStoreSpecs() });
}

function pickOwn<T extends object>(options: T): Partial<T> {
  const picked: Record<string, unknown> = {};
  for (const key of ["env", "stores", "connect", "runId", "log"]) {
    const descriptor = Object.getOwnPropertyDescriptor(options, key);
    if (descriptor !== undefined && Object.hasOwn(descriptor, "value") && descriptor.value !== undefined) picked[key] = descriptor.value;
  }
  return picked as Partial<T>;
}
