import { describe, expect, it } from "vitest";

import { awsCredentialsFromEnvironment } from "./aws-sigv4.js";
import {
  NEPTUNE_ANALYTICS_STATEMENTS,
  NeptuneAnalyticsMemoryStore,
  createNeptuneAnalyticsFetchClient
} from "./memory-neptune-analytics.js";
import { memoryRecordEmbeddingText } from "../embedding.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/**
 * THE LIVE SMOKE: the ONLY bed that touches a real Neptune Analytics graph, and therefore the only
 * evidence for the shapes the fake asserts — the JSON `ExecuteQuery` body, `language:
 * "OPEN_CYPHER"`, the `{"results": [...]}` payload, and above all the two items the module header
 * flags as ambiguous or unverified in the published docs: whether `graphIdentifier` belongs on the
 * header (as the API reference shows) or only in the host prefix (as the user guide's example
 * implies), and whether the vector procedures accept a PARAMETERIZED embedding at all — the
 * `topK.byEmbedding` page says the `embedding` argument "must be static", and a parameter may or
 * may not satisfy that. A failure here on the ann arm would be a real finding.
 *
 * Everything the fake-kit run proves stays labelled `KIT-PASS(FAKE)` until this file is green.
 *
 *   export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...   # AWS_SESSION_TOKEN honoured
 *   export OMEGA_TEST_NEPTUNE_GRAPH_ID=g-0123456789
 *   export OMEGA_TEST_NEPTUNE_GRAPH_REGION=us-east-2
 *   export OMEGA_TEST_NEPTUNE_GRAPH_DIMENSION=32             # optional; enables the ann arm
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-neptune-analytics.live.test.ts
 *
 * The smoke writes under a unique per-run partition property and deletes every node it created in
 * `finally`, so a green run leaves the graph as it found it.
 */

const GRAPH_ID = process.env.OMEGA_TEST_NEPTUNE_GRAPH_ID;
const REGION = process.env.OMEGA_TEST_NEPTUNE_GRAPH_REGION ?? process.env.AWS_REGION;
const DIMENSION = Number(process.env.OMEGA_TEST_NEPTUNE_GRAPH_DIMENSION ?? "0");
const CREDENTIALS = awsCredentialsFromEnvironment();

async function reachable(): Promise<boolean> {
  if (GRAPH_ID === undefined || REGION === undefined || CREDENTIALS === undefined) {
    return false;
  }
  try {
    const client = createNeptuneAnalyticsFetchClient({ graphIdentifier: GRAPH_ID, region: REGION, credentials: CREDENTIALS });
    const response = (await Promise.race([
      client.executeQuery(NEPTUNE_ANALYTICS_STATEMENTS.ping),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 8000))
    ])) as { results?: unknown[] };
    return Array.isArray(response?.results);
  } catch {
    return false;
  }
}
const credentialed = GRAPH_ID !== undefined && REGION !== undefined && CREDENTIALS !== undefined;
const live = await reachable();

describe.skipIf(!live)("NeptuneAnalyticsMemoryStore live smoke (real graph)", () => {
  it("round-trips a record and its exact vector against the real graph, then leaves it clean", async () => {
    const partition = `smoke_${process.pid}_${Date.now()}`;
    const embedder = createForgeEmbedder(DIMENSION > 0 ? DIMENSION : 32);
    const client = createNeptuneAnalyticsFetchClient({ graphIdentifier: GRAPH_ID!, region: REGION!, credentials: CREDENTIALS! });
    // The ann arm runs only when the graph's fixed dimension is stated, because it cannot be read
    // from the data plane and a guess writes embeddings the graph rejects.
    const ann = DIMENSION > 0;
    const store = await NeptuneAnalyticsMemoryStore.open({
      neptuneAnalytics: { graphIdentifier: GRAPH_ID!, region: REGION!, credentials: CREDENTIALS! },
      partition,
      embedder,
      graph: true,
      lexical: true,
      ...(ann ? { retrievalMode: "ann" as const, vectorDimensions: DIMENSION } : {})
    });
    try {
      const record = await store.put({
        scope: "agent",
        agentId: "live-smoke",
        content: "live smoke: xenolith brecciation scheduling note",
        tags: ["smoke"],
        importance: 0.5
      });
      const listed = (await store.list()).find((row) => row.id === record.id);
      expect(JSON.stringify(listed)).toBe(JSON.stringify(record));

      expect(await store.indexVectors()).toBe(1);
      // In ann mode this exercises `neptune.algo.vectors.upsert` AND `topK.byEmbedding` with a
      // parameterized embedding — the "must be static" question the docs leave open.
      const served = await store.vectorSearch({ text: "xenolith", recordIds: [record.id], scopes: ["agent"] });
      expect(served?.matches[0]?.vector).toEqual(await embedder.embed(memoryRecordEmbeddingText(record), "document"));

      const results = await store.search({ text: "xenolith brecciation", scopes: ["agent"], agentId: "live-smoke", limit: 5 });
      expect(results.some((hit) => hit.record.id === record.id)).toBe(true);

      expect(await store.delete(record.id)).toBe(true);
      expect(await store.list()).toEqual([]);
    } finally {
      await client
        .executeQuery("MATCH (n:OmegaMemoryRecord {partition: $partition}) DETACH DELETE n", { partition })
        .catch(() => undefined);
      await client
        .executeQuery("MATCH (v:OmegaMemoryVector {partition: $partition}) DETACH DELETE v", { partition })
        .catch(() => undefined);
      await store.close();
    }
  }, 180_000);
});

describe.skipIf(live)("NeptuneAnalyticsMemoryStore live smoke (credentials absent or graph unreachable)", () => {
  const reason = credentialed
    ? `credentials present but ${GRAPH_ID} did not answer POST /queries within 8s`
    : "no AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY plus OMEGA_TEST_NEPTUNE_GRAPH_ID/OMEGA_TEST_NEPTUNE_GRAPH_REGION in the environment";
  it.skip(`skipped honestly: ${reason} — NOT proven against a real graph: whether graphIdentifier belongs on the header or only in the host prefix (the docs say both), whether the vector procedures accept a PARAMETERIZED embedding given the documented "must be static" rule, the ExecuteQuery payload shape, "neptune-graph" as the SigV4 service, and neptune.algo.vectors.upsert/topK.byEmbedding semantics; the kit verdict stays KIT-PASS(FAKE)`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
