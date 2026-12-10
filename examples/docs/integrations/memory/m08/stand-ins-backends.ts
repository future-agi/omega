// Test plumbing for the code shared by every M08 backend page, never shown on a page: open each of
// the ten stores over its stand-in, with its own client and signing, and report how many records
// the backend itself holds. The agent and record-management tests run the same page code on each.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { VertexVectorSearchMemoryStore } from "@omega/core";
import {
  AzureAISearchMemoryStore,
  FalkorDbMemoryStore,
  KuzuLocalMemoryStore,
  KuzuMemoryStore,
  MemgraphMemoryStore,
  Neo4jMemoryStore,
  NeptuneAnalyticsMemoryStore,
  NeptuneMemoryStore,
  S3VectorsMemoryStore,
  type MemoryRecord,
  type MemoryStore
} from "@omega/memory";
import { startFalkorStandIn } from "./stand-ins-falkor.ts";
import { createCypherGraphStandIn, neo4jQueryApiFetch, startBoltStandIn } from "./stand-ins-graph.ts";
import { kuzuStandIn } from "./stand-ins-kuzu.ts";
import * as kuzu from "./stand-ins-kuzu-local.ts";
import {
  TEST_AWS,
  azureSearchStandIn,
  neptuneAnalyticsStandIn,
  neptuneStandIn,
  s3VectorsIndexes,
  s3VectorsStandIn,
  vertexIndexFor,
  vertexVectorSearchStandIn,
  writeTestServiceAccount
} from "./stand-ins-saas.ts";

export type BackendStore = MemoryStore & {
  close(): unknown;
  putExact(record: MemoryRecord): Promise<MemoryRecord>;
};

export interface OpenedBackend {
  readonly store: BackendStore;
  /** How many records the backend itself holds, read from the stand-in, not through the store. */
  records(): number | Promise<number>;
}

export interface Backend {
  readonly name: string;
  open(t: TestContext): Promise<OpenedBackend>;
}

let kuzuLocalPaths = 0;

export const BACKENDS: readonly Backend[] = [
  {
    name: "Neo4j",
    async open() {
      const server = neo4jQueryApiFetch();
      const store = await Neo4jMemoryStore.open({ neo4j: { fetch: server.fetch } });
      return { store, records: () => server.databases.get("neo4j")!.records.length };
    }
  },
  {
    name: "Memgraph",
    async open(t) {
      const graph = createCypherGraphStandIn();
      const server = await startBoltStandIn(graph);
      t.after(() => server.close());
      const store = await MemgraphMemoryStore.open({ memgraph: { host: "127.0.0.1", port: server.port } });
      return { store, records: () => graph.records.length };
    }
  },
  {
    name: "FalkorDB",
    async open(t) {
      const server = await startFalkorStandIn();
      t.after(() => server.close());
      const store = await FalkorDbMemoryStore.open({ redis: { host: "127.0.0.1", port: server.port } });
      return { store, records: () => server.graphs.get(0)!.get("omega_memory")!.records.length };
    }
  },
  {
    name: "Kuzu",
    async open() {
      const server = kuzuStandIn();
      const store = await KuzuMemoryStore.open({ kuzu: { fetch: server.fetch } });
      return { store, records: () => server.tables.get("omega_memory_records")!.size };
    }
  },
  {
    name: "Kuzu Local",
    async open() {
      const path = `./omega-kuzu-shared-${(kuzuLocalPaths += 1)}`;
      // The stand-in keeps tables in memory, with no files to rebuild, so the physical scrub after a delete
      // (scrubOnDelete, on by default) is off here; packages/memory tests it against real database files.
      const store = await KuzuLocalMemoryStore.open(path, { loadModule: async () => kuzu, scrubOnDelete: false });
      return { store, records: () => kuzu.databases.get(path)!.get("OmegaRecord")!.rows.size };
    }
  },
  {
    name: "Neptune",
    async open() {
      const endpoint = "https://my-cluster.cluster-abc123.us-east-1.neptune.amazonaws.com:8182";
      const server = neptuneStandIn(endpoint);
      const store = await NeptuneMemoryStore.open({ neptune: { endpoint, region: "us-east-1", credentials: TEST_AWS, fetch: server.fetch } });
      return { store, records: () => server.transport.records.size };
    }
  },
  {
    name: "Neptune Analytics",
    async open() {
      const graph = neptuneAnalyticsStandIn("https://g-0123456789.us-east-1.neptune-graph.amazonaws.com");
      const store = await NeptuneAnalyticsMemoryStore.open({
        neptuneAnalytics: { graphIdentifier: "g-0123456789", region: "us-east-1", credentials: TEST_AWS, fetch: graph.fetch }
      });
      return { store, records: () => graph.transport.records.size };
    }
  },
  {
    name: "S3 Vectors",
    async open() {
      const s3 = s3VectorsStandIn("https://s3vectors.us-east-1.api.aws", { vectorBucketName: "acme-agent-memory", indexes: s3VectorsIndexes() });
      const store = await S3VectorsMemoryStore.open({
        vectorBucketName: "acme-agent-memory",
        s3Vectors: { region: "us-east-1", credentials: TEST_AWS, fetch: s3.fetch }
      });
      return { store, records: () => s3.transport.vectors("omega-memory-records").size };
    }
  },
  {
    name: "Azure AI Search",
    async open() {
      const azure = azureSearchStandIn();
      const store = await AzureAISearchMemoryStore.open({
        azure: { endpoint: "https://my-service.search.windows.net", apiKey: "test-admin-key", fetch: azure.fetch }
      });
      return { store, records: () => azure.service.documents("omega-memory-records").size };
    }
  },
  {
    name: "Vertex AI Vector Search",
    async open(t) {
      const dir = mkdtempSync(join(tmpdir(), "omega-docs-vertex-shared-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const vertex = vertexVectorSearchStandIn();
      const store = await VertexVectorSearchMemoryStore.open({
        ...vertexIndexFor(vertex.service),
        vertex: { serviceAccountPath: writeTestServiceAccount(dir), fetch: vertex.fetch }
      });
      const records = () =>
        [...vertex.service.datapoints.values()].filter((point) => typeof point.embeddingMetadata.record === "string").length;
      return { store, records };
    }
  }
];
