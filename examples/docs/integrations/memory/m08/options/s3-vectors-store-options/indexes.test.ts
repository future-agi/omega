// The store reads `<indexPrefix>-records` and `<indexPrefix>-vectors` in the named bucket and never
// creates them; a stated vectorDimensions that contradicts the vectors index refuses to open, and so
// does an index whose record or vector blob key is filterable, or a missing bucket name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { S3VectorsMemoryStore } from "@omega/memory";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { TEST_AWS, s3VectorsIndexes, s3VectorsStandIn } from "../../stand-ins-saas.ts";
import { main } from "./indexes.ts";

const ENDPOINT = "https://s3vectors.us-east-1.api.aws";
const s3Vectors = { region: "us-east-1", credentials: TEST_AWS };

test("the prefix names the two indexes, and a wrong dimension is refused", async () => {
  const s3 = s3VectorsStandIn(ENDPOINT, { vectorBucketName: "acme-agent-memory", indexes: s3VectorsIndexes("support-memory", 3) });
  const { listed, refused } = await withGlobalFetch(s3.fetch, () => main(s3Vectors));

  assert.deepEqual(listed, ["Keep all receipts."]);
  const getIndex = s3.transport.calls.filter((call) => call.operation === "GetIndex").map((call) => (call.body as { indexName: string }).indexName);
  assert.deepEqual(getIndex.slice(0, 2), ["support-memory-records", "support-memory-vectors"]);
  assert.match(refused, /configured vectorDimensions 768 contradicts index support-memory-vectors's actual dimension 3/);
});

test("an index whose blob key is filterable is refused at open", async () => {
  const indexes = {
    "omega-memory-records": { dimension: 1, nonFilterableMetadataKeys: [] },
    "omega-memory-vectors": { dimension: 3, nonFilterableMetadataKeys: ["exact"] }
  };
  const s3 = s3VectorsStandIn(ENDPOINT, { vectorBucketName: "acme-agent-memory", indexes });
  await withGlobalFetch(s3.fetch, () =>
    assert.rejects(
      S3VectorsMemoryStore.open({ s3Vectors, vectorBucketName: "acme-agent-memory" }),
      /must be created with "record" in metadataConfiguration.nonFilterableMetadataKeys/
    )
  );
});

test("an empty vectorBucketName is refused before any request", async () => {
  const s3 = s3VectorsStandIn(ENDPOINT, { vectorBucketName: "acme-agent-memory", indexes: s3VectorsIndexes() });
  await withGlobalFetch(s3.fetch, () =>
    assert.rejects(S3VectorsMemoryStore.open({ s3Vectors, vectorBucketName: "" }), /vectorBucketName is required/)
  );
  assert.equal(s3.seen.length, 0);
});
