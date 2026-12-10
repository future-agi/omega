// Every operation goes through the injected transport: two GetIndex calls and a ListVectors at open,
// one PutVectors per put, one ListVectors per search.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { TEST_AWS, s3VectorsIndexes, s3VectorsStandIn } from "../../stand-ins-saas.ts";
import { main } from "./client.ts";

test("every operation goes through the injected transport", async () => {
  const s3 = s3VectorsStandIn("https://s3vectors.us-east-1.api.aws", { vectorBucketName: "acme-agent-memory", indexes: s3VectorsIndexes() });
  const counts = await withGlobalFetch(s3.fetch, () => main({ region: "us-east-1", credentials: TEST_AWS }));
  assert.deepEqual(counts, { GetIndex: 2, ListVectors: 2, PutVectors: 1 });
  assert.equal(s3.seen.length, 5);
});
