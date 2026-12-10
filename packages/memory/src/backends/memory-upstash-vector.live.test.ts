import { describe, expect, it } from "vitest";

import { UpstashVectorMemoryStore, createUpstashVectorFetchClient } from "./memory-upstash-vector.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/**
 * THE WIRE SMOKE for the Upstash Vector driver: a REAL index behind real credentials, because the
 * conformance run in `memory-upstash-vector.test.ts` is against a FAKE transport and says so —
 * KIT-PASS(FAKE) proves the driver, and only this file can prove the wire (auth header, envelope
 * shapes, the DELETE verbs, eventual consistency). The Qdrant lane's first live call earned its
 * keep in one request (`vector: {}` vs a 400 no fake would produce); this file exists so this
 * backend's equivalent surprise has somewhere to surface.
 *
 * Credential-gated, not reachability-gated: a SaaS index cannot be started by a test runner, so
 * absence of credentials is the ONLY honest skip. With credentials set, a network failure FAILS —
 * it must not masquerade as a skip (the measured-reachability lesson, inverted for SaaS).
 *
 *   UPSTASH_VECTOR_REST_URL=https://<index>.upstash.io \
 *   UPSTASH_VECTOR_REST_TOKEN=... \
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-upstash-vector.live.test.ts
 *
 * The smoke writes only under its own `livesmoke_<pid>_<t>` namespace prefix and deletes those
 * namespaces (`DELETE /delete-namespace/{ns}`) on the way out.
 *
 * EVENTUAL CONSISTENCY is the one hazard the other drivers' twins do not have: an upsert can sit
 * in `pendingVectorCount` before `/range` sees it, and there is no `?refresh=true` analog. Every
 * read below therefore polls to a deadline before asserting; a flake here is a real finding, not
 * noise to retry away.
 */

// The console's own names first, the repo's OMEGA_TEST_ convention as the alias — both honest.
const URL = process.env.UPSTASH_VECTOR_REST_URL ?? process.env.OMEGA_TEST_UPSTASH_VECTOR_URL ?? "";
const TOKEN = process.env.UPSTASH_VECTOR_REST_TOKEN ?? process.env.OMEGA_TEST_UPSTASH_VECTOR_TOKEN ?? "";
const credentialed = URL.length > 0 && TOKEN.length > 0;

const EMBEDDER = createForgeEmbedder(32);

async function until<T>(deadlineMs: number, read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const value = await read();
    if (accept(value) || Date.now() > deadline) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

describe.skipIf(!credentialed)("UpstashVectorMemoryStore live smoke (credentialed SaaS index)", () => {
  it("round-trips a record and its exact float64 vector over the real wire, then deletes its namespaces", async () => {
    const prefix = `livesmoke_${process.pid}_${Date.now()}`;
    const client = createUpstashVectorFetchClient({ url: URL, token: TOKEN });
    const store = await UpstashVectorMemoryStore.open({
      client,
      namespacePrefix: prefix,
      embedder: EMBEDDER,
      lexical: null
    });
    try {
      const record = await store.put({
        scope: "agent",
        agentId: "livesmoke",
        content: "upstash live smoke: xenolith brecciation supplier note",
        tags: ["livesmoke"],
        importance: 0.5
      });

      // put -> visible: poll for eventual consistency, then assert (a miss at the deadline FAILS).
      const listed = await until(20_000, () => store.list(), (rows) => rows.length === 1);
      expect(listed.map((row) => row.id)).toEqual([record.id]);

      // A restarted store re-learns seq from the service, not from this process's memory.
      const reopened = await UpstashVectorMemoryStore.open({ client, namespacePrefix: prefix, embedder: EMBEDDER, lexical: null });
      expect((await reopened.list()).map((row) => row.id)).toEqual([record.id]);

      // indexVectors persists the exact float64 string; vectorSearch serves it back byte-true.
      expect(await store.indexVectors()).toBe(1);
      const expected = await EMBEDDER.embed("upstash live smoke: xenolith brecciation supplier note livesmoke", "document");
      const response = await until(
        20_000,
        () => store.vectorSearch({ text: "supplier note", recordIds: [record.id], scopes: ["agent"] }),
        (value) => (value?.matches.length ?? 0) === 1
      );
      expect(response?.matches).toEqual([{ id: record.id, vector: expected }]);

      // The retrieval law runs over the wire-backed store like any other.
      const found = await store.search({ text: "xenolith brecciation", scopes: ["agent"], agentId: "livesmoke", limit: 5 });
      expect(found[0]?.record.id).toBe(record.id);

      // DELETE verb + the service's own deleted count — this is what converts the verb to PROVED.
      expect(await store.delete(record.id)).toBe(true);
      const emptied = await until(20_000, () => store.list(), (rows) => rows.length === 0);
      expect(emptied).toEqual([]);
    } finally {
      for (const namespace of [`${prefix}_records`, `${prefix}_vectors`]) {
        await client.request("DELETE", `/delete-namespace/${namespace}`).catch(() => undefined);
      }
      await store.close();
    }
  }, 120_000);
});

describe.skipIf(credentialed)("UpstashVectorMemoryStore live smoke (credentials absent)", () => {
  it.skip("skipped honestly: UPSTASH_VECTOR_REST_URL / UPSTASH_VECTOR_REST_TOKEN not set — the wire is UNPROVEN and the kit row stays KIT-PASS(FAKE)", () => {
    /* The named skip IS the honest report; a fake pass here would count a wire nobody measured. */
  });
});
