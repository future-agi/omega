// The example runs as written, through the store's own SigV4-signed fetch client, against the
// in-process emulator of the Neptune Analytics query API that the store's conformance kit uses (CI
// calls no AWS service). Every request is a signed JSON POST to the graph's /queries endpoint with
// the graph id in a signed header, and each record is stored as its exact JSON.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./neptune-analytics.ts";
import { withGlobalFetch } from "./stand-ins-graph.ts";
import { TEST_AWS_ENV, neptuneAnalyticsStandIn, withAwsEnv } from "./stand-ins-saas.ts";
import { pageOutputAfter } from "../live-output.ts";

const ENDPOINT = "https://g-0123456789.us-east-1.neptune-graph.amazonaws.com";

test("the example signs every request and finds the invoice rule", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const graph = neptuneAnalyticsStandIn(ENDPOINT);
  const hits = await withAwsEnv(TEST_AWS_ENV, () => withGlobalFetch(graph.fetch, () => main()));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), pageOutputAfter("docs/public-docs/integrations/memory/neptune-analytics.md", "examples/docs/integrations/memory/m08/neptune-analytics.ts"), "prints what the page shows");

  assert.deepEqual(hits.map((hit) => hit.record.content), ["Invoices above 50,000 USD need a second signature."]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "11.50 Invoices above 50,000 USD need a second signature."
  ]);
  for (const request of graph.seen) {
    assert.equal(request.url, `${ENDPOINT}/queries`);
    assert.equal(request.headers.graphidentifier, "g-0123456789");
    assert.match(request.headers.authorization ?? "", /Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/neptune-graph\/aws4_request, SignedHeaders=[^,]*graphidentifier/);
  }
  const stored = [...graph.transport.records.values()];
  assert.equal(stored.length, 2);
  for (const node of stored) assert.equal(node.record, JSON.stringify(JSON.parse(node.record)));
});
