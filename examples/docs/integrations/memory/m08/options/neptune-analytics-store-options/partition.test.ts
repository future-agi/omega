// Each partition sees only its own records, and the partition travels as a query parameter.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { TEST_AWS, neptuneAnalyticsStandIn } from "../../stand-ins-saas.ts";
import { main } from "./partition.ts";

test("partition isolates tenants on one graph", async () => {
  const graph = neptuneAnalyticsStandIn("https://g-0123456789.us-east-1.neptune-graph.amazonaws.com");
  const seen = await withGlobalFetch(graph.fetch, () =>
    main({ graphIdentifier: "g-0123456789", region: "us-east-1", credentials: TEST_AWS })
  );

  assert.deepEqual(seen, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.deepEqual([...graph.transport.records.values()].map((node) => node.partition).sort(), ["acme", "globex"]);
  assert.ok(graph.transport.calls.every((call) => !call.query.includes("acme") && !call.query.includes("globex")));
});
