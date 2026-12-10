// Each prefix sees only its own records in the shared index: every datapoint carries its prefix as
// an `omega_ns` restrict, and each prefix keeps its own manifest datapoint.
import assert from "node:assert/strict";
import { test } from "node:test";
import { vertexVectorSearchDatapointId } from "@omega/core";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { vertexIndexFor, vertexVectorSearchStandIn } from "../../stand-ins-saas.ts";
import { main } from "./datapoint-prefix.ts";

test("datapointPrefix isolates tenants on one index", async () => {
  const vertex = vertexVectorSearchStandIn();
  const seen = await withGlobalFetch(vertex.fetch, () =>
    main({ ...vertexIndexFor(vertex.service), vertex: { tokenSource: async () => "token-for-tests" } })
  );

  assert.deepEqual(seen, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  const namespaces = [...vertex.service.datapoints.values()].map((point) => point.restricts.find((r) => r.namespace === "omega_ns")?.allowList?.[0]);
  assert.deepEqual([...new Set(namespaces)].sort(), ["acme", "globex"]);
  assert.ok(vertex.service.datapoints.has(vertexVectorSearchDatapointId("acme", "manifest", "")));
  assert.ok(vertex.service.datapoints.has(vertexVectorSearchDatapointId("globex", "manifest", "")));
});
