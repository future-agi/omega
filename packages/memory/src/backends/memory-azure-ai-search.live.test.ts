import { describe, expect, it } from "vitest";

import {
  AzureAISearchMemoryStore,
  azureSearchKeyToken,
  createAzureSearchFetchClient
} from "./memory-azure-ai-search.js";
import { memoryRecordEmbeddingText } from "../embedding.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryRecord } from "../types.js";

/**
 * THE LIVE SMOKE for the Azure AI Search driver — the arm the fake CANNOT carry: a real service's
 * auth, its real 400s, and its near-real-time visibility (there is no `refresh=true` here; a write
 * may be invisible to the next search for a short interval, so this suite POLLS instead of
 * asserting read-your-writes).
 *
 * Credential-gated exactly as the daemon suites are reachability-gated, and for the same reason: a
 * skipped suite is an honest report, a fake-passing one counts a backend nobody measured. To run:
 *
 *   OMEGA_TEST_AZURE_SEARCH_ENDPOINT=https://<service>.search.windows.net \
 *   OMEGA_TEST_AZURE_SEARCH_API_KEY=<ADMIN key — index creation and writes need admin, not query> \
 *     pnpm --filter @omega/memory exec vitest run src/backends/memory-azure-ai-search.live.test.ts
 *
 * Budget notes, priced before anyone pays them: the FREE tier allows 3 indexes TOTAL, and this
 * suite creates exactly 2 (one prefix) and deletes both in `finally` — which is also why the full
 * conformance kit (≈6 stores × 2 indexes) deliberately does NOT run live; the kit's evidence is
 * bought against the fake and labelled KIT-PASS(FAKE) in `memory-azure-ai-search.test.ts`.
 */

const ENDPOINT = process.env.OMEGA_TEST_AZURE_SEARCH_ENDPOINT;
const API_KEY = process.env.OMEGA_TEST_AZURE_SEARCH_API_KEY;
const live = ENDPOINT !== undefined && ENDPOINT.length > 0 && API_KEY !== undefined && API_KEY.length > 0;

const EMBEDDER = createForgeEmbedder(32);

const RECORD: MemoryRecord = {
  id: "mem_live_smoke_1",
  scope: "agent",
  agentId: "agent-live-smoke",
  content: "azure live smoke: exact float64 round-trip 0.12345678901234568",
  tags: ["smoke"],
  importance: 0.5,
  createdAt: "2026-08-08T00:00:00.000Z",
  updatedAt: "2026-08-08T00:00:00.000Z"
};

/** Poll until `probe` returns non-undefined or the budget runs out — the NRT accommodation. */
async function eventually<T>(probe: () => Promise<T | undefined>, timeoutMs = 30_000, stepMs = 1_000): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await probe();
    if (found !== undefined || Date.now() >= deadline) {
      return found;
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

describe.skipIf(!live)("AzureAISearchMemoryStore live smoke (real service)", () => {
  it("round-trips a record and an exact float64 vector through the real service, then cleans up", async () => {
    const prefix = `omega-live-smoke-${Date.now()}`;
    const azure = { endpoint: ENDPOINT!, apiKey: API_KEY! };
    const admin = createAzureSearchFetchClient(azure);
    try {
      const store = await AzureAISearchMemoryStore.open({ azure, indexPrefix: prefix, embedder: EMBEDDER, graph: true, lexical: true });
      await store.putExact(RECORD);

      // Near-real-time: poll for visibility rather than asserting read-your-writes.
      const listed = await eventually(async () => {
        const rows = await store.list();
        return rows.length > 0 ? rows : undefined;
      });
      expect(listed, "the write never became visible within 30s — NRT latency exceeded the budget").toBeDefined();
      // Byte-identity: the record comes back as the exact JSON.stringify bytes it left as.
      expect(JSON.stringify(listed![0])).toBe(JSON.stringify(RECORD));

      expect(await store.indexVectors()).toBe(1);
      const served = await eventually(async () => {
        const response = await store.vectorSearch({ text: RECORD.content, recordIds: [RECORD.id] });
        return (response?.matches.length ?? 0) > 0 ? response : undefined;
      });
      expect(served?.matches.map((match) => match.id)).toEqual([RECORD.id]);
      // The stored vector is the exact float64 the embedder produced — nothing renumbered it.
      const expected = await EMBEDDER.embed(memoryRecordEmbeddingText(RECORD), "document");
      expect(JSON.stringify(served?.matches[0]?.vector)).toBe(JSON.stringify(expected));

      // A second store on the same indexes re-embeds nothing — vectors survived, in this space.
      const second = await AzureAISearchMemoryStore.open({ azure, indexPrefix: prefix, embedder: EMBEDDER, graph: true, lexical: true });
      expect(await second.indexVectors()).toBe(0);

      expect(await store.delete(RECORD.id)).toBe(true);
      const vectorsGone = await eventually(async () => {
        const response = await second.vectorSearch({ text: RECORD.content, recordIds: [RECORD.id] });
        return (response?.matches.length ?? 0) === 0 ? true : undefined;
      });
      expect(vectorsGone).toBe(true);
    } finally {
      // The whole footprint: 2 indexes on one prefix (the free tier allows 3 TOTAL).
      for (const suffix of ["-records", "-vectors"]) {
        await admin.request("DELETE", `/indexes('${prefix}${suffix}')`).catch(() => undefined);
      }
    }
  }, 180_000);

  it("rejects a hostile record id nowhere: tokens keep every id inside the documented key charset", async () => {
    // Pure client-side property re-asserted here so the live file states it where a reader looks:
    // raw ids never reach a key or a filter; tokens do, and tokens are [A-Za-z0-9_=-].
    for (const hostile of ["it's", "a,b", "a|b", "space y", "naïve"]) {
      expect(azureSearchKeyToken(hostile)).toMatch(/^k[A-Za-z0-9_-]*$/);
    }
  });
});

describe.skipIf(live)("AzureAISearchMemoryStore live smoke (credentials absent)", () => {
  it.skip("skipped honestly: OMEGA_TEST_AZURE_SEARCH_ENDPOINT / OMEGA_TEST_AZURE_SEARCH_API_KEY are not set — export both (ADMIN key) to run the live smoke; see this file's header for the exact command", () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
