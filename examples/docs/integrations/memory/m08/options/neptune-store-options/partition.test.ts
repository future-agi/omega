// Each partition sees only its own records, the partition travels as a query parameter, and a
// retrievalMode other than "exact" is refused at open before any request is sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NeptuneMemoryStore } from "@omega/memory";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { TEST_AWS, neptuneStandIn } from "../../stand-ins-saas.ts";
import { main } from "./partition.ts";

const ENDPOINT = "https://my-cluster.cluster-abc123.us-east-1.neptune.amazonaws.com:8182";
const neptune = { endpoint: ENDPOINT, region: "us-east-1", credentials: TEST_AWS };

test("partition isolates tenants on one cluster", async () => {
  const server = neptuneStandIn(ENDPOINT);
  const seen = await withGlobalFetch(server.fetch, () => main(neptune));

  assert.deepEqual(seen, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.deepEqual([...server.transport.records.values()].map((node) => node.partition).sort(), ["acme", "globex"]);
  assert.ok(server.transport.calls.every((call) => !call.query.includes("acme") && !call.query.includes("globex")));
});

test("retrievalMode 'ann' is refused before any request", async () => {
  const server = neptuneStandIn(ENDPOINT);
  await withGlobalFetch(server.fetch, () =>
    assert.rejects(
      NeptuneMemoryStore.open({ neptune, retrievalMode: "ann" as "exact" }),
      /Neptune Database has no vector index — only retrievalMode 'exact' exists here/
    )
  );
  assert.equal(server.seen.length, 0);
});
