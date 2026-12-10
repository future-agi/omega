import { afterAll, describe, expect, it } from "vitest";

import { InMemoryMemoryStore } from "@omega/memory/stores";
import { seedMemoryStoreExact } from "@omega/memory/conformance";
import { memoryRecordEmbeddingText } from "@omega/memory/machinery";
import {
  VertexVectorSearchMemoryStore,
  vertexVectorSearchDatapointId,
  vertexVectorSearchVectorDatapointId,
  type VertexVectorSearchStoreOptions
} from "./memory-vertex-vector-search.js";
import { createVertexVectorSearchFetchTransport } from "./memory-vertex-vector-search-client.js";
import { resolveVertexCredentialsPath } from "./vertex-credentials.js";
import { createForgeEmbedder } from "./runtime-tool-forge.js";
import type { MemoryQuery } from "./types.js";

/**
 * THE LIVE SMOKE against a REAL deployed Vertex AI Vector Search index — the arm that can REFUTE
 * what the fake-transport kit (`memory-vertex-vector-search.test.ts`, KIT-PASS(FAKE)) can only
 * assume. First among those assumptions, and the one this driver's whole record-storage design
 * rides on: that `readIndexDatapoints` returns `embeddingMetadata` with the record JSON string
 * BYTE-IDENTICAL. A fake cannot buy that fact; only this file can.
 *
 * Gated on credentials AND a deployed index named by env, because the infrastructure is a
 * PURCHASE: an index deploys in tens of minutes and bills per node-hour while deployed (~$0.10/hr
 * on e2-standard-2×1). Nothing here creates or deletes infrastructure — the lane that deploys owns
 * the teardown (LANE-CLAIM-2026-08-08-VERTEX-VECTOR-SEARCH.md has the runbook). Absent config, the
 * suite SKIPS visibly, by name, never green:
 *
 *   OMEGA_TEST_VVS_INDEX        projects/{p}/locations/{l}/indexes/{id}
 *   OMEGA_TEST_VVS_ENDPOINT     projects/{p}/locations/{l}/indexEndpoints/{id}
 *   OMEGA_TEST_VVS_DEPLOYED_ID  the deployed-index id
 *   OMEGA_TEST_VVS_PUBLIC_DOMAIN the endpoint's publicEndpointDomainName
 *   (+ OMEGA_VERTEX_CREDS / OMEGA_VERTEX_SA / GOOGLE_APPLICATION_CREDENTIALS for the SA key;
 *    OMEGA_TEST_VVS_DIMS optional, default 32 — must match the index)
 *
 * Streaming upserts are eventually consistent at the endpoint, so every read here POLLS, bounded,
 * and the assertions state what was awaited. That is exactly why the CONFORMANCE verdict stays on
 * the fake: a byte-identity bar with a racing read in the middle would flake, and a flaky counted
 * cell is worse than an honestly labelled one.
 */

const INDEX = process.env.OMEGA_TEST_VVS_INDEX;
const ENDPOINT = process.env.OMEGA_TEST_VVS_ENDPOINT;
const DEPLOYED = process.env.OMEGA_TEST_VVS_DEPLOYED_ID;
const DOMAIN = process.env.OMEGA_TEST_VVS_PUBLIC_DOMAIN;
const DIMS = Number(process.env.OMEGA_TEST_VVS_DIMS ?? 32);
const CREDS = resolveVertexCredentialsPath();
const missing = [
  ...(INDEX === undefined ? ["OMEGA_TEST_VVS_INDEX"] : []),
  ...(ENDPOINT === undefined ? ["OMEGA_TEST_VVS_ENDPOINT"] : []),
  ...(DEPLOYED === undefined ? ["OMEGA_TEST_VVS_DEPLOYED_ID"] : []),
  ...(DOMAIN === undefined ? ["OMEGA_TEST_VVS_PUBLIC_DOMAIN"] : []),
  ...(CREDS === undefined ? ["OMEGA_VERTEX_CREDS|OMEGA_VERTEX_SA|GOOGLE_APPLICATION_CREDENTIALS"] : [])
];
const live = missing.length === 0;

const EMBEDDER = createForgeEmbedder(DIMS);
const PREFIX = `live_${process.pid}_${Date.now()}`;
const written = new Set<string>();

async function until<T>(what: string, read: () => Promise<T | undefined>, attempts = 24, delayMs = 5_000): Promise<T> {
  for (let i = 0; i < attempts; i += 1) {
    const value = await read();
    if (value !== undefined) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error(`live vertex index never became consistent for: ${what} (${attempts}×${delayMs}ms)`);
}

describe.skipIf(!live)("VertexVectorSearchMemoryStore live smoke (real deployed index)", () => {
  const transport = live ? createVertexVectorSearchFetchTransport() : undefined;
  const storeOptions = (): VertexVectorSearchStoreOptions => ({
    indexName: INDEX!,
    endpointName: ENDPOINT!,
    deployedIndexId: DEPLOYED!,
    queryBaseUrl: `https://${DOMAIN}`,
    vectorDimensions: DIMS,
    datapointPrefix: PREFIX,
    transport: transport!,
    embedder: EMBEDDER,
    graph: true,
    lexical: true
  });

  afterAll(async () => {
    // Leave the shared index as this suite found it: remove every datapoint this prefix wrote.
    if (transport === undefined || written.size === 0) {
      return;
    }
    const region = /\/locations\/([^/]+)\//.exec(INDEX!)?.[1];
    await transport.request("POST", `https://${region}-aiplatform.googleapis.com/v1/${INDEX}:removeDatapoints`, {
      datapointIds: [...written]
    });
  }, 60_000);

  it("SETTLES THE EXISTENTIAL ASSUMPTION: embeddingMetadata round-trips the record string byte-identically", async () => {
    const awkward = JSON.stringify({
      id: "mem_live_roundtrip",
      content: "précision 0.12345678901234568 and 1e-9 and é",
      importance: 0.30000000000000004
    });
    const dpId = vertexVectorSearchDatapointId(PREFIX, "record", "mem_live_roundtrip");
    written.add(dpId);
    const vector = new Array<number>(DIMS).fill(0);
    vector[0] = 1;
    const region = /\/locations\/([^/]+)\//.exec(INDEX!)?.[1];
    await transport!.request("POST", `https://${region}-aiplatform.googleapis.com/v1/${INDEX}:upsertDatapoints`, {
      datapoints: [{ datapointId: dpId, featureVector: vector, embeddingMetadata: { record: awkward } }]
    });
    const got = await until("metadata round-trip", async () => {
      const response = (await transport!.request("POST", `https://${DOMAIN}/v1/${ENDPOINT}:readIndexDatapoints`, {
        deployedIndexId: DEPLOYED,
        ids: [dpId]
      })) as { datapoints?: { embeddingMetadata?: { record?: unknown } }[] };
      return response?.datapoints?.[0];
    });
    expect(got.embeddingMetadata?.record).toBe(awkward);
  }, 180_000);

  it("a store round-trips records, survives a reopen, serves exact float64 vectors, and matches the in-process law", async () => {
    // Mint the corpus the way the kit does, so ids/timestamps are real minted records.
    const scratch = new InMemoryMemoryStore({ embedder: null, lexical: null });
    await scratch.put({ scope: "agent", agentId: "live", content: "Marisol owns the quarterly ledger reconciliation", tags: ["ownership"], importance: 0.7 });
    await scratch.put({ scope: "agent", agentId: "live", content: "the quarterly ledger reconciliation moved to March", tags: ["schedule"], importance: 0.8 });
    await scratch.put({ scope: "agent", agentId: "live", content: "idiosyncratic vocabulary: xenolith brecciation", tags: ["rare"], importance: 0.5 });
    const bundle = await scratch.exportSnapshot();
    for (const record of bundle.records) {
      written.add(vertexVectorSearchDatapointId(PREFIX, "record", record.id));
      written.add(vertexVectorSearchVectorDatapointId(PREFIX, EMBEDDER.id ?? "unknown", record.id));
    }
    written.add(vertexVectorSearchDatapointId(PREFIX, "manifest", ""));

    const store = await VertexVectorSearchMemoryStore.open(storeOptions());
    await seedMemoryStoreExact(store, bundle);
    await until("all records visible", async () => {
      const listed = await store.list();
      return listed.length === bundle.records.length ? listed : undefined;
    });
    expect(JSON.stringify(await store.list())).toBe(JSON.stringify(bundle.records));

    // A SECOND store on the same prefix learns the roster from the manifest — durability across
    // a process boundary, the property the no-enumeration service made hard.
    const reopened = await VertexVectorSearchMemoryStore.open(storeOptions());
    expect(JSON.stringify(await reopened.list())).toBe(JSON.stringify(bundle.records));

    // Vectors: persisted once, re-embedded never, served as EXACT float64 despite float32 freight.
    expect(await store.indexVectors()).toBe(bundle.records.length);
    await until("vectors visible", async () => {
      const response = await store.vectorSearch({
        text: "quarterly reconciliation",
        recordIds: bundle.records.map((record) => record.id),
        scopes: ["agent"]
      });
      return (response?.matches.length ?? 0) === bundle.records.length ? response : undefined;
    });
    expect(await reopened.indexVectors()).toBe(0);
    const response = await store.vectorSearch({
      text: "quarterly reconciliation",
      recordIds: bundle.records.map((record) => record.id),
      scopes: ["agent"]
    });
    const first = bundle.records[0]!;
    const served = response?.matches.find((match) => match.id === first.id)?.vector;
    expect(served).toEqual(await EMBEDDER.embed(memoryRecordEmbeddingText(first), "document"));

    // The law above the backend: byte-identical results to the in-process reference on the same
    // corpus, all four legs on — the base arm of the kit, bought once, live.
    const reference = new InMemoryMemoryStore({ embedder: EMBEDDER, graph: true, lexical: true });
    await reference.restoreSnapshot(bundle);
    const query: MemoryQuery = { text: "what moved to March for Marisol", scopes: ["agent"], agentId: "live", limit: 10 };
    expect(JSON.stringify(await store.search(query))).toBe(JSON.stringify(await reference.search(query)));
  }, 300_000);
});

describe.skipIf(live)("VertexVectorSearchMemoryStore live smoke (not configured)", () => {
  it.skip(`skipped honestly: missing ${missing.join(", ")} — a deployed Vertex AI Vector Search index is a PURCHASE (~$0.10/hr while deployed); see LANE-CLAIM-2026-08-08-VERTEX-VECTOR-SEARCH.md for the create/teardown runbook. The driver's kit evidence is KIT-PASS(FAKE) in memory-vertex-vector-search.test.ts.`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
