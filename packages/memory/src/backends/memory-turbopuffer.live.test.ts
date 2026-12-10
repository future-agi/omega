import { describe, expect, it } from "vitest";

import { TurbopufferMemoryStore, createTurbopufferFetchClient, turbopufferVectorNamespace } from "./memory-turbopuffer.js";
import { memoryRecordEmbeddingText } from "../embedding.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/**
 * THE LIVE SMOKE: the ONLY bed that touches the real turbopuffer service, and therefore the only
 * evidence that the request/response shapes the fake transport asserts
 * (`memory-turbopuffer-fake.ts`) are the shapes turbopuffer actually serves. Everything the
 * fake-kit run proves stays labelled `KIT-PASS(FAKE)` until this file has ALSO been green against a
 * real organization — the two are never conflated, and the selector incident is the standing reason
 * why: every test green, the mechanism inert, only the live call caught it.
 *
 * Gated on CREDENTIALS + measured reachability, not on an env flag alone: without a key the suite
 * is SKIPPED — visibly, in the reporter, with the un-proven claims NAMED in the skip — never green.
 *
 *   export OMEGA_TEST_TURBOPUFFER_URL=https://gcp-us-central1.turbopuffer.com
 *   export OMEGA_TEST_TURBOPUFFER_API_KEY=tpuf_...        # TURBOPUFFER_API_KEY also honoured
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-turbopuffer.live.test.ts
 *
 * The smoke writes ONLY under a unique per-run namespace prefix and deletes both namespaces in
 * `finally`, so a green run leaves the organization as it found it. It POLLS for read-visibility
 * because the documented guarantee is best-effort read-after-write, not immediate — the polling is
 * part of the honest story, not a flake guard.
 */

const BASE_URL = process.env.OMEGA_TEST_TURBOPUFFER_URL ?? process.env.TURBOPUFFER_URL;
const API_KEY = process.env.OMEGA_TEST_TURBOPUFFER_API_KEY ?? process.env.TURBOPUFFER_API_KEY;

async function reachable(): Promise<boolean> {
  if (BASE_URL === undefined || API_KEY === undefined) {
    return false;
  }
  try {
    const client = createTurbopufferFetchClient({ baseUrl: BASE_URL, apiKey: API_KEY });
    const listed = await Promise.race([
      client.request("GET", "/v1/namespaces"),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 8000))
    ]);
    return listed !== undefined && listed !== null;
  } catch {
    return false;
  }
}
const credentialed = BASE_URL !== undefined && API_KEY !== undefined;
const live = await reachable();

/** Poll until `probe` returns true or ~30s elapse — the read-after-write window, made explicit. */
async function eventually(probe: () => Promise<boolean>): Promise<boolean> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (await probe()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return probe();
}

describe.skipIf(!live)("TurbopufferMemoryStore live smoke (real namespace)", () => {
  it("round-trips a record and its exact vector against the real service, then leaves the org clean", async () => {
    const prefix = `smoke_${process.pid}_${Date.now()}`;
    const embedder = createForgeEmbedder(32);
    const client = createTurbopufferFetchClient({ baseUrl: BASE_URL!, apiKey: API_KEY! });
    const store = await TurbopufferMemoryStore.open({
      turbopuffer: { baseUrl: BASE_URL!, apiKey: API_KEY! },
      namespacePrefix: prefix,
      embedder,
      graph: true,
      lexical: true
    });
    try {
      const record = await store.put({
        scope: "agent",
        agentId: "live-smoke",
        content: "live smoke: xenolith brecciation scheduling note",
        tags: ["smoke"],
        importance: 0.5
      });
      // Best-effort read-after-write, measured rather than assumed: wait until the write is readable.
      expect(await eventually(async () => (await store.list()).some((row) => row.id === record.id))).toBe(true);
      // The stored record survives BYTE-identically — the string-not-structure claim, live.
      const listed = (await store.list()).find((row) => row.id === record.id);
      expect(JSON.stringify(listed)).toBe(JSON.stringify(record));

      expect(await store.indexVectors()).toBe(1);
      expect(
        await eventually(async () => {
          const response = await store.vectorSearch({ text: "xenolith", recordIds: [record.id], scopes: ["agent"] });
          return response?.matches.length === 1;
        })
      ).toBe(true);
      const served = await store.vectorSearch({ text: "xenolith", recordIds: [record.id], scopes: ["agent"] });
      // The exact float64 vector round-trips through a filterable:false string attribute; the
      // service cannot renumber a string.
      expect(served?.matches[0]?.vector).toEqual(await embedder.embed(memoryRecordEmbeddingText(record), "document"));

      const results = await store.search({ text: "xenolith brecciation", scopes: ["agent"], agentId: "live-smoke", limit: 5 });
      expect(results.some((hit) => hit.record.id === record.id)).toBe(true);

      expect(await store.delete(record.id)).toBe(true);
      expect(await eventually(async () => (await store.list()).length === 0)).toBe(true);
    } finally {
      // Leave the organization as found: drop both smoke namespaces entirely.
      await client.request("DELETE", `/v2/namespaces/${prefix}_records`).catch(() => undefined);
      await client.request("DELETE", `/v2/namespaces/${turbopufferVectorNamespace(prefix, embedder.id ?? "unknown")}`).catch(() => undefined);
      await store.close();
    }
  }, 180_000);
});

describe.skipIf(live)("TurbopufferMemoryStore live smoke (credentials absent or service unreachable)", () => {
  const reason = credentialed
    ? `credentials present but nothing answered GET /v1/namespaces at ${BASE_URL} within 8s`
    : "no OMEGA_TEST_TURBOPUFFER_URL/OMEGA_TEST_TURBOPUFFER_API_KEY in the environment";
  it.skip(`skipped honestly: ${reason} — NOT proven against the real service: the v2 write/query bodies, whether distance_metric is accepted on a vectorless namespace, include_attributes projection, the 64-byte id rejection, filterable:false schema handling, and the read-after-write window; the kit verdict stays KIT-PASS(FAKE)`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
