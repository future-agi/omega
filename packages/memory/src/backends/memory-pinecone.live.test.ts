import { describe, expect, it } from "vitest";

import { PineconeMemoryStore, createPineconeFetchClient } from "./memory-pinecone.js";
import { memoryRecordEmbeddingText } from "../embedding.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/**
 * THE LIVE SMOKE: the ONLY bed that touches the real Pinecone service, and therefore the only
 * evidence that the request/response shapes the fake transport asserts (`memory-pinecone-fake.ts`)
 * are the shapes Pinecone actually serves. Everything the fake-kit run proves stays labelled
 * `KIT-PASS(FAKE)` until this file has ALSO been green against a real index — the two are never
 * conflated, and the selector incident is the standing reason why: every test green, the mechanism
 * inert, only the live call caught it.
 *
 * Gated on CREDENTIALS + measured reachability, not on an env flag alone: without a key the suite
 * is SKIPPED — visibly, in the reporter, with the un-proven claims NAMED in the skip — never
 * green. With a key but nothing answering `describe_index_stats`, it is skipped with that stated
 * instead: "skipped" must mean absent, not merely slow (the measured-reachability lesson).
 *
 *   export OMEGA_TEST_PINECONE_HOST=https://<index>-<project>.svc.<region>.pinecone.io
 *   export OMEGA_TEST_PINECONE_API_KEY=<key>          # PINECONE_INDEX_HOST / PINECONE_API_KEY also honoured
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-pinecone.live.test.ts
 *
 * The smoke writes ONLY under a unique per-run namespace prefix and deletes it in `finally`, so a
 * green run leaves the index as it found it. It POLLS for read-visibility because the serverless
 * service is EVENTUALLY consistent — the polling is part of the honest story, not a flake guard.
 */

const HOST = process.env.OMEGA_TEST_PINECONE_HOST ?? process.env.PINECONE_INDEX_HOST;
const API_KEY = process.env.OMEGA_TEST_PINECONE_API_KEY ?? process.env.PINECONE_API_KEY;

async function reachable(): Promise<boolean> {
  if (HOST === undefined || API_KEY === undefined) {
    return false;
  }
  try {
    const client = createPineconeFetchClient({ host: HOST, apiKey: API_KEY });
    const stats = (await Promise.race([
      client.request("POST", "/describe_index_stats", {}),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 8000))
    ])) as { dimension?: unknown };
    return typeof stats?.dimension === "number";
  } catch {
    return false;
  }
}
const credentialed = HOST !== undefined && API_KEY !== undefined;
const live = await reachable();

/** Poll until `probe` returns true or ~30s elapse — the eventual-consistency window, made explicit. */
async function eventually(probe: () => Promise<boolean>): Promise<boolean> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (await probe()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return probe();
}

describe.skipIf(!live)("PineconeMemoryStore live smoke (real serverless index)", () => {
  it("round-trips a record and its exact vector against the real service, then leaves the index clean", async () => {
    const prefix = `smoke_${process.pid}_${Date.now()}`;
    const client = createPineconeFetchClient({ host: HOST!, apiKey: API_KEY! });
    const stats = (await client.request("POST", "/describe_index_stats", {})) as { dimension: number };
    // The embedder takes the INDEX's width, so the native values are real, not placeholders.
    const embedder = createForgeEmbedder(stats.dimension);
    const store = await PineconeMemoryStore.open({
      pinecone: { host: HOST!, apiKey: API_KEY! },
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
      // Eventual consistency, measured rather than assumed: wait until the write is readable.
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
      // The exact float64 vector round-trips through metadata; the service cannot renumber a string.
      expect(served?.matches[0]?.vector).toEqual(await embedder.embed(memoryRecordEmbeddingText(record), "document"));

      const results = await store.search({ text: "xenolith brecciation", scopes: ["agent"], agentId: "live-smoke", limit: 5 });
      expect(results.some((hit) => hit.record.id === record.id)).toBe(true);

      expect(await store.delete(record.id)).toBe(true);
      expect(await eventually(async () => (await store.list()).length === 0)).toBe(true);
    } finally {
      // Leave the index as found: drop both smoke namespaces entirely.
      await client.request("POST", "/vectors/delete", { namespace: `${prefix}_records`, deleteAll: true }).catch(() => undefined);
      await client.request("POST", "/vectors/delete", { namespace: `${prefix}_vectors`, deleteAll: true }).catch(() => undefined);
      await store.close();
    }
  }, 180_000);
});

// Declared only when the index is not reachable, so a passing live run does not also list this skip.
if (!live) {
  describe("PineconeMemoryStore live smoke (credentials absent or index unreachable)", () => {
    const reason = credentialed
      ? `credentials present but nothing answered describe_index_stats at ${HOST} within 8s`
      : "no OMEGA_TEST_PINECONE_HOST/OMEGA_TEST_PINECONE_API_KEY (or PINECONE_INDEX_HOST/PINECONE_API_KEY) in the environment";
    it.skip(`skipped honestly: ${reason} — NOT proven against the real service: list/fetch/query/upsert response shapes, the 40KB metadata rejection, id charset limits, and the eventual-consistency window; the kit verdict stays KIT-PASS(FAKE)`, () => {
      /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
    });
  });
}

// The erasure retry against the real service, declared after the skip block above so its lines stay put.
describe.skipIf(!live)("PineconeMemoryStore live erasure (real serverless index)", () => {
  it("erases records verifiably against the eventually consistent service: with the default re-read retry every receipt is verified", async () => {
    // The 2026-10-08 acceptance run saw `verified:false` on 6 of 9 deletes here, because the receipt re-read
    // the index once while the deleted record was still listed. `verifiablyDeleteMemory` now re-reads up to
    // `verifyAttempts` (default 5) times; this is that retry against the real service, with the defaults.
    // Imported here, not at the top, so the line numbers that pages cite in this file do not move.
    const { verifiablyDeleteMemory } = await import("../memory-deletion.js");
    const prefix = `erase_${process.pid}_${Date.now()}`;
    const client = createPineconeFetchClient({ host: HOST!, apiKey: API_KEY! });
    const stats = (await client.request("POST", "/describe_index_stats", {})) as { dimension: number };
    const store = await PineconeMemoryStore.open({
      pinecone: { host: HOST!, apiKey: API_KEY! },
      namespacePrefix: prefix,
      embedder: createForgeEmbedder(stats.dimension)
    });
    // Count the store's reads: the receipt reads once to find the record, then once per verify attempt.
    let reads = 0;
    const counted = new Proxy(store, {
      get(target, property) {
        if (property === "list") {
          return async (...args: Parameters<typeof target.list>) => {
            reads += 1;
            return target.list(...args);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    });
    try {
      const contents = ["erasure probe: the vault code is 7781", "erasure probe: the boat is moored at pier 9", "erasure probe: the badge pin is 4410"];
      const records: Awaited<ReturnType<typeof store.put>>[] = [];
      for (const content of contents) {
        records.push(await store.put({ scope: "agent", agentId: "live-erasure", content, tags: ["erasure"], importance: 0.5 }));
      }
      expect(await eventually(async () => (await store.list()).length === contents.length)).toBe(true);
      expect(await store.indexVectors()).toBe(contents.length);

      const rereads: number[] = [];
      for (const record of records) {
        reads = 0;
        const receipt = await verifiablyDeleteMemory(counted, record.id);
        rereads.push(reads - 1);
        expect(receipt).toMatchObject({ recordId: record.id, found: true, deleted: true, verified: true });
      }
      console.info(`[memory-pinecone.live] verify re-reads per delete: ${rereads.join(", ")} (1 = consistent on the first read)`);
      expect(await store.list()).toEqual([]);
      // The vectors namespace forgets them too: a search pinned to the erased ids finds nothing.
      expect(
        await eventually(async () => {
          const response = await store.vectorSearch({ text: "erasure probe", recordIds: records.map((r) => r.id), scopes: ["agent"] });
          return (response?.matches.length ?? 0) === 0;
        })
      ).toBe(true);
    } finally {
      await client.request("POST", "/vectors/delete", { namespace: `${prefix}_records`, deleteAll: true }).catch(() => undefined);
      await client.request("POST", "/vectors/delete", { namespace: `${prefix}_vectors`, deleteAll: true }).catch(() => undefined);
      await store.close();
    }
  }, 240_000);
});
