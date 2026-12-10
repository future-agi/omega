// Every statement goes through the injected transport: a 503 on one request is retried once and the
// write still lands. With `client` set, the `neptune` block is not needed at all.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { TEST_AWS, neptuneStandIn } from "../../stand-ins-saas.ts";
import { main } from "./client.ts";

const ENDPOINT = "https://my-cluster.cluster-abc123.us-east-1.neptune.amazonaws.com:8182";

test("a throttled statement is retried by the injected transport", async () => {
  const server = neptuneStandIn(ENDPOINT);
  let failed = false;
  const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
    if (!failed && String(init?.body).includes("MERGE")) {
      failed = true;
      return new Response("ThrottlingException", { status: 503 });
    }
    return server.fetch(input, init);
  }) as typeof fetch;
  const result = await withGlobalFetch(flaky, () => main({ endpoint: ENDPOINT, region: "us-east-1", credentials: TEST_AWS }));

  assert.deepEqual(result, { listed: ["Keep all receipts."], retries: 1 });
  assert.equal(server.transport.records.size, 1);
});
