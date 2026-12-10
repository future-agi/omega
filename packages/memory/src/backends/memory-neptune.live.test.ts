import { describe, expect, it } from "vitest";

import { awsCredentialsFromEnvironment } from "./aws-sigv4.js";
import { NEPTUNE_STATEMENTS, NeptuneMemoryStore, createNeptuneFetchClient } from "./memory-neptune.js";
import { memoryRecordEmbeddingText } from "../embedding.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/**
 * THE LIVE SMOKE: the ONLY bed that touches a real Neptune cluster, and therefore the only evidence
 * that the shapes the fake asserts are the shapes Neptune serves — the `{"results": [...]}`
 * envelope, the form-urlencoded request with `parameters` as a JSON string, `MERGE` with
 * `coalesce`, and (the one the emulator structurally cannot reproduce) the documented
 * 200-then-error-appended-mid-stream behaviour that the transport guards against. Everything the
 * fake-kit run proves stays labelled `KIT-PASS(FAKE)` until this file has ALSO been green.
 *
 * Gated on CREDENTIALS + measured reachability, never on an env flag alone. A Neptune cluster is
 * reachable only from inside its VPC, so this will skip on any developer laptop — which is a fact
 * about the product, stated, not a gap this suite forgot.
 *
 *   export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...   # AWS_SESSION_TOKEN honoured
 *   export OMEGA_TEST_NEPTUNE_ENDPOINT=https://<cluster>.<region>.neptune.amazonaws.com:8182
 *   export OMEGA_TEST_NEPTUNE_REGION=us-east-1
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-neptune.live.test.ts
 *
 * The smoke writes under a unique per-run partition property and deletes every node it created in
 * `finally`, so a green run leaves the graph as it found it.
 */

const ENDPOINT = process.env.OMEGA_TEST_NEPTUNE_ENDPOINT;
const REGION = process.env.OMEGA_TEST_NEPTUNE_REGION ?? process.env.AWS_REGION;
const CREDENTIALS = awsCredentialsFromEnvironment();

async function reachable(): Promise<boolean> {
  if (ENDPOINT === undefined || REGION === undefined || CREDENTIALS === undefined) {
    return false;
  }
  try {
    const client = createNeptuneFetchClient({ endpoint: ENDPOINT, region: REGION, credentials: CREDENTIALS });
    const response = (await Promise.race([
      client.openCypher(NEPTUNE_STATEMENTS.ping),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 8000))
    ])) as { results?: unknown[] };
    return Array.isArray(response?.results);
  } catch {
    return false;
  }
}
const credentialed = ENDPOINT !== undefined && REGION !== undefined && CREDENTIALS !== undefined;
const live = await reachable();

describe.skipIf(!live)("NeptuneMemoryStore live smoke (real cluster)", () => {
  it("round-trips a record and its exact vector against the real cluster, then leaves the graph clean", async () => {
    const partition = `smoke_${process.pid}_${Date.now()}`;
    const embedder = createForgeEmbedder(32);
    const client = createNeptuneFetchClient({ endpoint: ENDPOINT!, region: REGION!, credentials: CREDENTIALS! });
    const store = await NeptuneMemoryStore.open({
      neptune: { endpoint: ENDPOINT!, region: REGION!, credentials: CREDENTIALS! },
      partition,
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
      // The stored record survives BYTE-identically — the string-not-map claim, live.
      const listed = (await store.list()).find((row) => row.id === record.id);
      expect(JSON.stringify(listed)).toBe(JSON.stringify(record));

      // The replacement rule lives in the GRAPH (`coalesce(n.seq, $seq)`), not in this process.
      await store.putExact({ ...record, content: "amended live smoke note" });
      expect((await store.list()).length).toBe(1);

      expect(await store.indexVectors()).toBe(1);
      const served = await store.vectorSearch({ text: "xenolith", recordIds: [record.id], scopes: ["agent"] });
      expect(served?.matches[0]?.vector).toEqual(
        await embedder.embed(memoryRecordEmbeddingText({ ...record, content: "amended live smoke note" }), "document")
      );

      const results = await store.search({ text: "xenolith brecciation", scopes: ["agent"], agentId: "live-smoke", limit: 5 });
      expect(results.some((hit) => hit.record.id === record.id)).toBe(true);

      expect(await store.delete(record.id)).toBe(true);
      expect(await store.list()).toEqual([]);
    } finally {
      // Leave the graph as found: drop every node this partition created, records and vectors.
      await client
        .openCypher("MATCH (n:OmegaMemoryRecord {partition: $partition}) DETACH DELETE n", { partition })
        .catch(() => undefined);
      await client
        .openCypher("MATCH (v:OmegaMemoryVector {partition: $partition}) DETACH DELETE v", { partition })
        .catch(() => undefined);
      await store.close();
    }
  }, 180_000);
});

describe.skipIf(live)("NeptuneMemoryStore live smoke (credentials absent or cluster unreachable)", () => {
  const reason = credentialed
    ? `credentials present but ${ENDPOINT} did not answer /openCypher within 8s (a Neptune cluster is reachable only from inside its VPC)`
    : "no AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY plus OMEGA_TEST_NEPTUNE_ENDPOINT/OMEGA_TEST_NEPTUNE_REGION in the environment";
  it.skip(`skipped honestly: ${reason} — NOT proven against a real cluster: the form-urlencoded query/parameters shape, the {"results":[...]} envelope, MERGE with coalesce keeping seq, "neptune-db" as the SigV4 service under IAM auth, and the documented 200-then-error-mid-stream behaviour the transport guards against; the kit verdict stays KIT-PASS(FAKE)`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
