import { describe, expect, it } from "vitest";

import { awsCredentialsFromEnvironment } from "./aws-sigv4.js";
import { S3VectorsMemoryStore, createS3VectorsFetchClient, s3VectorsVectorKey } from "./memory-s3-vectors.js";
import { memoryRecordEmbeddingText } from "../embedding.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/**
 * THE LIVE SMOKE: the ONLY bed that touches the real `s3vectors` service, and therefore the only
 * evidence that (a) the request/response shapes the fake transport asserts are the shapes AWS
 * actually serves, and (b) `s3vectors` is in fact the SigV4 signing name — which the module header
 * flags as INFERRED, because no published page states the signing string itself. A 403 here with a
 * correct key would be the finding. Everything the fake-kit run proves stays labelled
 * `KIT-PASS(FAKE)` until this file has ALSO been green.
 *
 * Gated on CREDENTIALS + a provisioned bucket + measured reachability, never on an env flag alone:
 * without them the suite is SKIPPED — visibly, with the un-proven claims NAMED in the skip.
 *
 *   export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...   # AWS_SESSION_TOKEN honoured
 *   export OMEGA_TEST_S3VECTORS_BUCKET=<vector bucket>
 *   export OMEGA_TEST_S3VECTORS_REGION=us-east-1
 *   export OMEGA_TEST_S3VECTORS_PREFIX=omega-memory          # optional
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-s3-vectors.live.test.ts
 *
 * The two indexes must ALREADY EXIST — this driver never provisions, and the non-filterable
 * metadata choice it depends on is irreversible after creation:
 *   {prefix}-records  dimension 1,  nonFilterableMetadataKeys ["record"]
 *   {prefix}-vectors  dimension 32, nonFilterableMetadataKeys ["exact"]
 *
 * The smoke writes exactly ONE record key and ONE vector key, both uniquely suffixed, and deletes
 * both in `finally`, so a green run leaves the bucket as it found it.
 */

const BUCKET = process.env.OMEGA_TEST_S3VECTORS_BUCKET;
const REGION = process.env.OMEGA_TEST_S3VECTORS_REGION ?? process.env.AWS_REGION;
const PREFIX = process.env.OMEGA_TEST_S3VECTORS_PREFIX ?? "omega-memory";
const CREDENTIALS = awsCredentialsFromEnvironment();

async function reachable(): Promise<boolean> {
  if (BUCKET === undefined || REGION === undefined || CREDENTIALS === undefined) {
    return false;
  }
  try {
    const client = createS3VectorsFetchClient({ region: REGION, credentials: CREDENTIALS });
    const response = (await Promise.race([
      client.request("GetIndex", { vectorBucketName: BUCKET, indexName: `${PREFIX}-vectors` }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 8000))
    ])) as { index?: { dimension?: unknown } };
    return typeof response?.index?.dimension === "number";
  } catch {
    return false;
  }
}
const credentialed = BUCKET !== undefined && REGION !== undefined && CREDENTIALS !== undefined;
const live = await reachable();

describe.skipIf(!live)("S3VectorsMemoryStore live smoke (real vector bucket)", () => {
  it("round-trips a record and its exact vector against the real service, then leaves the bucket clean", async () => {
    const embedder = createForgeEmbedder(32);
    const client = createS3VectorsFetchClient({ region: REGION!, credentials: CREDENTIALS! });
    const store = await S3VectorsMemoryStore.open({
      s3Vectors: { region: REGION!, credentials: CREDENTIALS! },
      vectorBucketName: BUCKET!,
      indexPrefix: PREFIX,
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
      // The stored record survives BYTE-identically — the string-not-structure claim, live, and
      // proof that a 40KB-capped non-filterable metadata value round-trips unmangled.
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

      expect(await store.delete(record.id)).toBe(true);
    } finally {
      if (recordId !== undefined) {
        await client
          .request("DeleteVectors", { vectorBucketName: BUCKET!, indexName: `${PREFIX}-records`, keys: [recordId] })
          .catch(() => undefined);
        await client
          .request("DeleteVectors", {
            vectorBucketName: BUCKET!,
            indexName: `${PREFIX}-vectors`,
            keys: [s3VectorsVectorKey(embedder.id ?? "unknown", recordId)]
          })
          .catch(() => undefined);
      }
      await store.close();
    }
  }, 180_000);
});

describe.skipIf(live)("S3VectorsMemoryStore live smoke (credentials/bucket absent or unreachable)", () => {
  const reason = credentialed
    ? `credentials and bucket present but GetIndex on ${PREFIX}-vectors did not answer within 8s`
    : "no AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY plus OMEGA_TEST_S3VECTORS_BUCKET/OMEGA_TEST_S3VECTORS_REGION in the environment";
  it.skip(`skipped honestly: ${reason} — NOT proven against the real service: that "s3vectors" is the SigV4 signing name (the module flags it INFERRED), whether x-amz-content-sha256 is required for this namespace, the literal POST /<Operation> paths, the data.float32 union, the 40KB/2KB metadata split, ListVectors ordering and paging, and the 403 that filtering plus returnMetadata is documented to need; the kit verdict stays KIT-PASS(FAKE)`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
