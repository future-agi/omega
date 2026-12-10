// Every statement goes through the injected transport: the reachability check and the sequence
// read at open, then one MERGE for the put.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { TEST_AWS, neptuneAnalyticsStandIn } from "../../stand-ins-saas.ts";
import { main } from "./client.ts";

test("every statement goes through the injected transport", async () => {
  const graph = neptuneAnalyticsStandIn("https://g-0123456789.us-east-1.neptune-graph.amazonaws.com");
  const log = await withGlobalFetch(graph.fetch, () =>
    main({ graphIdentifier: "g-0123456789", region: "us-east-1", credentials: TEST_AWS })
  );
  assert.deepEqual(log.map((line) => line.split(" ")[0]), ["RETURN", "MATCH", "MERGE"]);
  assert.ok(log.every((line) => /^\w+ \d+ms$/.test(line)));
  assert.equal(graph.seen.length, 3);
});
