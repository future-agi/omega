import { describe, expect, it } from "vitest";

import { DatabricksVectorSearchMemoryStore, createDatabricksVectorSearchFetchClient } from "./memory-databricks-vector-search.js";
import { memoryRecordEmbeddingText } from "../embedding.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/**
 * THE LIVE SMOKE: the ONLY bed that touches a real Databricks workspace, and therefore the only
 * evidence that the shapes the fake asserts are the shapes Vector Search serves — `inputs_json` as
 * a JSON string, `scan`'s protobuf-style `Value` unions and exclusive `last_primary_key` cursor,
 * the `manifest`/`data_array` query envelope, and the two items the driver flags as inferred rather
 * than stated: whether `delete-data` really serializes its `primary_keys` array as REPEATED query
 * parameters (the OpenAPI default, not documented prose), and whether the query manifest lists the
 * appended `score` column at all. Everything the fake-kit run proves stays labelled
 * `KIT-PASS(FAKE)` until this file is green.
 *
 *   export OMEGA_TEST_DATABRICKS_URL=https://dbc-abcd1234-5678.cloud.databricks.com
 *   export OMEGA_TEST_DATABRICKS_TOKEN=dapi...          # DATABRICKS_TOKEN also honoured
 *   export OMEGA_TEST_DATABRICKS_RECORDS_INDEX=main.omega.memory_records
 *   export OMEGA_TEST_DATABRICKS_VECTORS_INDEX=main.omega.memory_vectors
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-databricks-vector-search.live.test.ts
 *
 * Both DIRECT_ACCESS indexes must ALREADY EXIST — this driver never provisions:
 *   records  primary_key id; columns id/seq/scope/record + an embedding vector column
 *   vectors  primary_key id; columns id/record_id/embedder_id/exact + an embedding vector column
 *            of width 32 (the smoke's embedder width)
 *
 * The smoke writes exactly one row per index and deletes both in `finally`.
 */

const WORKSPACE = process.env.OMEGA_TEST_DATABRICKS_URL;
const TOKEN = process.env.OMEGA_TEST_DATABRICKS_TOKEN ?? process.env.DATABRICKS_TOKEN;
const RECORDS_INDEX = process.env.OMEGA_TEST_DATABRICKS_RECORDS_INDEX;
const VECTORS_INDEX = process.env.OMEGA_TEST_DATABRICKS_VECTORS_INDEX;

async function reachable(): Promise<boolean> {
  if (WORKSPACE === undefined || TOKEN === undefined || RECORDS_INDEX === undefined || VECTORS_INDEX === undefined) {
    return false;
  }
  try {
    const client = createDatabricksVectorSearchFetchClient({ workspaceUrl: WORKSPACE, token: TOKEN });
    const response = (await Promise.race([
      client.request("GET", `/api/2.0/vector-search/indexes/${encodeURIComponent(VECTORS_INDEX)}`),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 8000))
    ])) as { direct_access_index_spec?: unknown };
    return response?.direct_access_index_spec !== undefined;
  } catch {
    return false;
  }
}
const credentialed = WORKSPACE !== undefined && TOKEN !== undefined && RECORDS_INDEX !== undefined && VECTORS_INDEX !== undefined;
const live = await reachable();

describe.skipIf(!live)("DatabricksVectorSearchMemoryStore live smoke (real workspace)", () => {
  it("round-trips a record and its exact vector against the real workspace, then leaves the indexes clean", async () => {
    const embedder = createForgeEmbedder(32);
    const store = await DatabricksVectorSearchMemoryStore.open({
      databricks: { workspaceUrl: WORKSPACE!, token: TOKEN! },
      recordsIndex: RECORDS_INDEX!,
      vectorsIndex: VECTORS_INDEX!,
      embedder,
      graph: true,
      lexical: true
    });
    let recordId: string | undefined;
    try {
      const record = await store.put({
        scope: "agent",
        agentId: `live-smoke-${process.pid}`,
        content: "live smoke: xenolith brecciation scheduling note",
        tags: ["smoke"],
        importance: 0.5
      });
      recordId = record.id;
      // The stored record survives BYTE-identically back through scan's Value unions.
      const listed = (await store.list()).find((row) => row.id === record.id);
      expect(JSON.stringify(listed)).toBe(JSON.stringify(record));

      expect(await store.indexVectors()).toBe(1);
      const served = await store.vectorSearch({ text: "xenolith", recordIds: [record.id], scopes: ["agent"] });
      expect(served?.matches[0]?.vector).toEqual(await embedder.embed(memoryRecordEmbeddingText(record), "document"));

      const results = await store.search({
        text: "xenolith brecciation",
        scopes: ["agent"],
        agentId: `live-smoke-${process.pid}`,
        limit: 5
      });
      expect(results.some((hit) => hit.record.id === record.id)).toBe(true);

      // The delete path is the one whose wire shape is INFERRED rather than documented in prose.
      expect(await store.delete(record.id)).toBe(true);
      expect((await store.list()).some((row) => row.id === record.id)).toBe(false);
    } finally {
      if (recordId !== undefined) {
        await store.delete(recordId).catch(() => undefined);
      }
      await store.close();
    }
  }, 180_000);
});

describe.skipIf(live)("DatabricksVectorSearchMemoryStore live smoke (credentials absent or workspace unreachable)", () => {
  const reason = credentialed
    ? `credentials present but ${WORKSPACE} did not answer GET the vectors index within 8s`
    : "no OMEGA_TEST_DATABRICKS_URL/TOKEN/RECORDS_INDEX/VECTORS_INDEX in the environment";
  it.skip(`skipped honestly: ${reason} — NOT proven against a real workspace: inputs_json as a JSON string, whether delete-data serializes primary_keys as REPEATED query parameters (an OpenAPI default, not documented prose), scan's Value unions and exclusive last_primary_key cursor, whether the query manifest lists the appended score column, and the 10MB bulk-upsert limit; the kit verdict stays KIT-PASS(FAKE)`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
