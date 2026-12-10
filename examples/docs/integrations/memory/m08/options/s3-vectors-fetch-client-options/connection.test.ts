// `endpoint` replaces the default host, the signature is scoped to the region and the service name,
// the session token and the payload hash are sent, and `fetch` sees every request. Without
// `endpoint` the host is `s3vectors.<region>.api.aws`; without `client` or `s3Vectors`, open() refuses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { S3VectorsMemoryStore } from "@omega/memory";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { TEST_AWS, s3VectorsIndexes, s3VectorsStandIn } from "../../stand-ins-saas.ts";
import { main } from "./connection.ts";

const buckets = { vectorBucketName: "acme-agent-memory", indexes: s3VectorsIndexes() };

test("requests go to the endpoint, signed for the region and service", async () => {
  const s3 = s3VectorsStandIn("https://s3vectors.vpce.internal.example.com", buckets);
  const sent = await withGlobalFetch(s3.fetch, () => main({ ...TEST_AWS, sessionToken: "session-token-for-tests" }));

  assert.deepEqual(sent, s3.seen.map((request) => `${request.method} ${request.url}`));
  assert.equal(sent[0], "POST https://s3vectors.vpce.internal.example.com/GetIndex");
  for (const request of s3.seen) {
    assert.equal(request.headers["x-amz-security-token"], "session-token-for-tests");
    assert.match(request.headers.authorization ?? "", /\/eu-west-1\/s3vectors\/aws4_request, SignedHeaders=/);
  }
});

test("without endpoint the host is built from the region", async () => {
  const s3 = s3VectorsStandIn("https://s3vectors.ap-south-1.api.aws", buckets);
  await withGlobalFetch(s3.fetch, async () => {
    const store = await S3VectorsMemoryStore.open({
      vectorBucketName: "acme-agent-memory",
      s3Vectors: { region: "ap-south-1", credentials: TEST_AWS }
    });
    await store.close();
  });
  assert.equal(s3.seen[0]!.url, "https://s3vectors.ap-south-1.api.aws/GetIndex");
});

test("open() refuses when there is neither client nor s3Vectors", async () => {
  await assert.rejects(S3VectorsMemoryStore.open({ vectorBucketName: "b" }), /supply either `client` \(a transport\) or `s3Vectors`/);
});
