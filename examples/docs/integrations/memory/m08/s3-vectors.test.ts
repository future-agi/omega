// The example runs as written, through the store's own SigV4-signed fetch client, against the
// in-process emulator of the S3 Vectors data plane that the store's conformance kit uses (CI calls
// no AWS service). open() reads both indexes, every request is a signed JSON POST named after its
// operation, and each record is stored as its exact JSON in non-filterable metadata.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./s3-vectors.ts";
import { withGlobalFetch } from "./stand-ins-graph.ts";
import { TEST_AWS_ENV, s3VectorsIndexes, s3VectorsStandIn, withAwsEnv } from "./stand-ins-saas.ts";
import { pageOutputAfter } from "../live-output.ts";

const ENDPOINT = "https://s3vectors.us-east-1.api.aws";

test("the example signs every request and finds the invoice rule", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const s3 = s3VectorsStandIn(ENDPOINT, { vectorBucketName: "acme-agent-memory", indexes: s3VectorsIndexes() });
  const hits = await withAwsEnv(TEST_AWS_ENV, () => withGlobalFetch(s3.fetch, () => main()));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), pageOutputAfter("docs/public-docs/integrations/memory/s3-vectors.md", "examples/docs/integrations/memory/m08/s3-vectors.ts"), "prints what the page shows");

  assert.deepEqual(hits.map((hit) => hit.record.content), ["Invoices above 50,000 USD need a second signature."]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "11.50 Invoices above 50,000 USD need a second signature."
  ]);
  assert.deepEqual(s3.seen.slice(0, 2).map((request) => request.url), [`${ENDPOINT}/GetIndex`, `${ENDPOINT}/GetIndex`]);
  for (const request of s3.seen) {
    assert.match(request.headers.authorization ?? "", /Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/s3vectors\/aws4_request/);
    assert.match(request.headers["x-amz-content-sha256"] ?? "", /^[0-9a-f]{64}$/);
  }
  const rows = [...s3.transport.vectors("omega-memory-records").values()];
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const text = String(row.metadata?.record);
    assert.equal(text, JSON.stringify(JSON.parse(text)));
  }
});
