import { describe, expect, it } from "vitest";

import { MochowMemoryStore, createMochowFetchClient, mochowVectorRowId } from "./memory-mochow.js";
import { memoryRecordEmbeddingText } from "../embedding.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/**
 * THE LIVE SMOKE: the ONLY bed that touches a real Baidu VectorDB instance, and therefore the only
 * evidence that the shapes the fake asserts are the shapes Mochow serves — the `{code, msg}`
 * envelope, the FOUR different row shapes, the `?select` marker pagination, the `Bearer
 * account=...&api_key=...` data-plane auth, and whether a table may exist with no `FLOAT_VECTOR`
 * field at all (which the documentation does not settle, and which the driver adapts to by reading
 * `?desc`). Everything the fake-kit run proves stays labelled `KIT-PASS(FAKE)` until this is green.
 *
 *   export OMEGA_TEST_MOCHOW_URL=http://<instance>.vdb.<region>.baidubce.com
 *   export OMEGA_TEST_MOCHOW_ACCOUNT=root
 *   export OMEGA_TEST_MOCHOW_API_KEY=...
 *   export OMEGA_TEST_MOCHOW_DATABASE=<database>
 *   export OMEGA_TEST_MOCHOW_PREFIX=omega_memory                # optional
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-mochow.live.test.ts
 *
 * Both tables must ALREADY EXIST — this driver never creates one, because a Mochow create carries a
 * partition count, a replication factor and an index spec, which is provisioning, not storage:
 *   {prefix}_records  id STRING pk, seq UINT64, scope STRING, record STRING
 *   {prefix}_vectors  id STRING pk, recordId STRING, space STRING, embedderId STRING,
 *                     exact STRING, vector FLOAT_VECTOR(32)
 *
 * The smoke writes exactly one record row and one vector row and deletes both in `finally`.
 */

const BASE_URL = process.env.OMEGA_TEST_MOCHOW_URL;
const ACCOUNT = process.env.OMEGA_TEST_MOCHOW_ACCOUNT;
const API_KEY = process.env.OMEGA_TEST_MOCHOW_API_KEY;
const DATABASE = process.env.OMEGA_TEST_MOCHOW_DATABASE;
const PREFIX = process.env.OMEGA_TEST_MOCHOW_PREFIX ?? "omega_memory";

async function reachable(): Promise<boolean> {
  if (BASE_URL === undefined || ACCOUNT === undefined || API_KEY === undefined || DATABASE === undefined) {
    return false;
  }
  try {
    const client = createMochowFetchClient({ baseUrl: BASE_URL, account: ACCOUNT, apiKey: API_KEY });
    const response = (await Promise.race([
      client.request("POST", "/v1/table?desc", { database: DATABASE, table: `${PREFIX}_vectors` }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 8000))
    ])) as { table?: unknown };
    return response?.table !== undefined;
  } catch {
    return false;
  }
}
const credentialed = BASE_URL !== undefined && ACCOUNT !== undefined && API_KEY !== undefined && DATABASE !== undefined;
const live = await reachable();

describe.skipIf(!live)("MochowMemoryStore live smoke (real instance)", () => {
  it("round-trips a record and its exact vector against the real instance, then leaves the tables clean", async () => {
    const embedder = createForgeEmbedder(32);
    const client = createMochowFetchClient({ baseUrl: BASE_URL!, account: ACCOUNT!, apiKey: API_KEY! });
    const store = await MochowMemoryStore.open({
      mochow: { baseUrl: BASE_URL!, account: ACCOUNT!, apiKey: API_KEY! },
      database: DATABASE!,
      tablePrefix: PREFIX,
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
      // The stored record survives BYTE-identically through a STRING field — the string-not-
      // structure claim, live, and proof `?select` returns FLAT rows as documented.
      const listed = (await store.list()).find((row) => row.id === record.id);
      expect(JSON.stringify(listed)).toBe(JSON.stringify(record));

      expect(await store.indexVectors()).toBe(1);
      // `?batchQuery` returns FLAT rows; if the service nested them under `row` like `?search`,
      // this is where the driver would come back empty.
      const served = await store.vectorSearch({ text: "xenolith", recordIds: [record.id], scopes: ["agent"] });
      expect(served?.matches[0]?.vector).toEqual(await embedder.embed(memoryRecordEmbeddingText(record), "document"));

      const results = await store.search({
        text: "xenolith brecciation",
        scopes: ["agent"],
        agentId: `live-smoke-${process.pid}`,
        limit: 5
      });
      expect(results.some((hit) => hit.record.id === record.id)).toBe(true);

      expect(await store.delete(record.id)).toBe(true);
    } finally {
      if (recordId !== undefined) {
        await client
          .request("POST", "/v1/row?delete", { database: DATABASE!, table: `${PREFIX}_records`, primaryKey: { id: recordId } })
          .catch(() => undefined);
        await client
          .request("POST", "/v1/row?delete", {
            database: DATABASE!,
            table: `${PREFIX}_vectors`,
            primaryKey: { id: mochowVectorRowId(embedder.id ?? "unknown", recordId) }
          })
          .catch(() => undefined);
      }
      await store.close();
    }
  }, 180_000);
});

describe.skipIf(live)("MochowMemoryStore live smoke (credentials absent or instance unreachable)", () => {
  const reason = credentialed
    ? `credentials present but ${BASE_URL} did not answer /v1/table?desc within 8s`
    : "no OMEGA_TEST_MOCHOW_URL/ACCOUNT/API_KEY/DATABASE in the environment";
  it.skip(`skipped honestly: ${reason} — NOT proven against a real instance: the "Bearer account=..&api_key=.." data-plane auth, the {code,msg} envelope, the four distinct row shapes, ?select marker pagination, whether a table may carry no FLOAT_VECTOR field, the 1 MiB STRING rejection, and whether the data plane serves HTTPS (the docs say HTTP with HTTPS "planned"); the kit verdict stays KIT-PASS(FAKE)`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
