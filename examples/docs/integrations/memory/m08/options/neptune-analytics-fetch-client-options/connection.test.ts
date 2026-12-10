// `endpoint` replaces the default graph host, `graphIdentifier` still travels as a signed header,
// the signature is scoped to the region and service, the session token is sent, and `fetch` sees
// every request. Without `endpoint`, the host is built from the graph id and the region.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NeptuneAnalyticsMemoryStore } from "@omega/memory";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { TEST_AWS, neptuneAnalyticsStandIn } from "../../stand-ins-saas.ts";
import { main } from "./connection.ts";

test("requests go to the given endpoint, signed for the region, with the graph id header", async () => {
  const graph = neptuneAnalyticsStandIn("https://graph-proxy.internal.example.com");
  const sent = await withGlobalFetch(graph.fetch, () => main({ ...TEST_AWS, sessionToken: "session-token-for-tests" }));

  assert.deepEqual(sent, graph.seen.map((request) => `${request.method} ${request.url}`));
  for (const request of graph.seen) {
    assert.equal(request.url, "https://graph-proxy.internal.example.com/queries");
    assert.equal(request.headers.graphidentifier, "g-0123456789");
    assert.equal(request.headers["x-amz-security-token"], "session-token-for-tests");
    assert.match(request.headers.authorization ?? "", /\/eu-west-1\/neptune-graph\/aws4_request, SignedHeaders=[^,]*graphidentifier/);
  }
});

test("without endpoint the host is built from the graph id and the region", async () => {
  const graph = neptuneAnalyticsStandIn("https://g-0123456789.ap-south-1.neptune-graph.amazonaws.com");
  await withGlobalFetch(graph.fetch, async () => {
    const store = await NeptuneAnalyticsMemoryStore.open({
      neptuneAnalytics: { graphIdentifier: "g-0123456789", region: "ap-south-1", credentials: TEST_AWS }
    });
    await store.close();
  });
  assert.equal(graph.seen[0]!.url, "https://g-0123456789.ap-south-1.neptune-graph.amazonaws.com/queries");
});
