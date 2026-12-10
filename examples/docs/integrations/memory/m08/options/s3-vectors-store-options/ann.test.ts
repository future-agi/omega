// In `ann` mode a search sends QueryVectors with topK = annLimit, filtered to this embedder's space
// and the admitted ids, and indexVectors() stores the real vector as the index's float32 data when
// its length fits the vectors index. In `exact` mode QueryVectors is never sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { S3VectorsMemoryStore, s3VectorsVectorKey } from "@omega/memory";
import { conceptEmbedder } from "../../stand-ins-embedder.ts";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { TEST_AWS, s3VectorsIndexes, s3VectorsStandIn } from "../../stand-ins-saas.ts";
import { main } from "./ann.ts";

const ENDPOINT = "https://s3vectors.us-east-1.api.aws";
const s3Vectors = { region: "us-east-1", credentials: TEST_AWS };
const buckets = { vectorBucketName: "acme-agent-memory", indexes: s3VectorsIndexes("omega-memory", 3) };

test("ann mode queries the index for annLimit candidates", async () => {
  const s3 = s3VectorsStandIn(ENDPOINT, buckets);
  const result = await withGlobalFetch(s3.fetch, () => main(conceptEmbedder(), s3Vectors));

  assert.deepEqual(result, {
    mode: "ann",
    hits: ["Invoices above 50,000 USD need a second signature.", "Signature cards are kept in the finance vault."]
  });
  const query = s3.transport.calls.find((call) => call.operation === "QueryVectors")?.body as { topK: number; filter: unknown };
  assert.equal(query.topK, 16);
  assert.match(JSON.stringify(query.filter), /"embedder_id":\{"\$eq":"concept-v1"\}/);
  const stored = s3.transport.vectors("omega-memory-vectors");
  const [first] = [...stored.values()];
  assert.equal(first!.key.startsWith(s3VectorsVectorKey("concept-v1", "").slice(0, 17)), true);
  assert.equal(first!.float32.length, 3);
});

test("exact mode never sends QueryVectors", async () => {
  const s3 = s3VectorsStandIn(ENDPOINT, buckets);
  await withGlobalFetch(s3.fetch, async () => {
    const store = await S3VectorsMemoryStore.open({ s3Vectors, vectorBucketName: "acme-agent-memory", embedder: conceptEmbedder() });
    await store.put({ scope: "global", content: "Invoices need a second signature.", tags: [], importance: 0.5 });
    await store.indexVectors();
    await store.search({ text: "who must sign the big bills", scopes: ["global"] });
  });
  assert.ok(!s3.transport.calls.some((call) => call.operation === "QueryVectors"));
  assert.ok(s3.transport.calls.some((call) => call.operation === "GetVectors"));
});
