// The example runs as written, through the store's own SigV4-signed fetch client, against the
// in-process emulator of Neptune's openCypher endpoint that the store's conformance kit uses (CI
// calls no AWS service). Every request is a signed form POST to /openCypher, and each record is
// stored as its exact JSON.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./neptune.ts";
import { withGlobalFetch } from "./stand-ins-graph.ts";
import { TEST_AWS_ENV, neptuneStandIn, withAwsEnv } from "./stand-ins-saas.ts";
import { pageOutputAfter } from "../live-output.ts";

test("the example signs every request and finds the invoice rule", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const neptune = neptuneStandIn();
  const hits = await withAwsEnv(TEST_AWS_ENV, () => withGlobalFetch(neptune.fetch, () => main()));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), pageOutputAfter("docs/public-docs/integrations/memory/neptune.md", "examples/docs/integrations/memory/m08/neptune.ts"), "prints what the page shows");

  assert.deepEqual(hits.map((hit) => hit.record.content), ["Invoices above 50,000 USD need a second signature."]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "11.50 Invoices above 50,000 USD need a second signature."
  ]);
  for (const request of neptune.seen) {
    assert.equal(request.url, "https://my-cluster.cluster-abc123.us-east-1.neptune.amazonaws.com:8182/openCypher");
    assert.equal(request.headers["content-type"], "application/x-www-form-urlencoded");
    assert.match(request.headers.authorization ?? "", /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/neptune-db\/aws4_request, /);
  }
  const stored = [...neptune.transport.records.values()];
  assert.equal(stored.length, 2);
  for (const node of stored) assert.equal(node.record, JSON.stringify(JSON.parse(node.record)));
});

test("without credentials the example stops before any request", async () => {
  const neptune = neptuneStandIn();
  await withAwsEnv({}, () =>
    withGlobalFetch(neptune.fetch, () => assert.rejects(main(), /Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY/))
  );
  assert.equal(neptune.seen.length, 0);
});
