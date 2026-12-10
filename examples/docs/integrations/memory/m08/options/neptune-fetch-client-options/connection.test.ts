// Every request goes to `<endpoint>/openCypher` (the port stays in the signed host), is signed for
// the given region and service with the given key, carries the session token, and passes through
// the custom fetch. Without `client` or `neptune`, open() refuses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NeptuneMemoryStore } from "@omega/memory";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { TEST_AWS, neptuneStandIn } from "../../stand-ins-saas.ts";
import { main } from "./connection.ts";

const ENDPOINT = "https://my-cluster.cluster-abc123.eu-west-1.neptune.amazonaws.com:8182";

test("requests are signed for the region and service, with the session token", async () => {
  const neptune = neptuneStandIn(ENDPOINT);
  const credentials = { ...TEST_AWS, sessionToken: "session-token-for-tests" };
  const sent = await withGlobalFetch(neptune.fetch, () => main(credentials));

  assert.deepEqual(sent, neptune.seen.map((request) => `${request.method} ${request.url}`), "the custom fetch saw every request");
  for (const request of neptune.seen) {
    assert.equal(request.url, `${ENDPOINT}/openCypher`);
    assert.equal(request.headers.host, "my-cluster.cluster-abc123.eu-west-1.neptune.amazonaws.com:8182");
    assert.equal(request.headers["x-amz-security-token"], "session-token-for-tests");
    assert.match(request.headers.authorization ?? "", /Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/neptune-db\/aws4_request, SignedHeaders=/);
  }
});

test("a different signingService changes the credential scope", async () => {
  const neptune = neptuneStandIn(ENDPOINT);
  await withGlobalFetch(neptune.fetch, async () => {
    const store = await NeptuneMemoryStore.open({
      neptune: { endpoint: ENDPOINT, region: "eu-west-1", credentials: TEST_AWS, signingService: "custom-proxy" }
    });
    await store.close();
  });
  assert.match(neptune.seen[0]!.headers.authorization ?? "", /\/eu-west-1\/custom-proxy\/aws4_request/);
});

test("open() refuses when there is neither client nor neptune", async () => {
  await assert.rejects(NeptuneMemoryStore.open({}), /supply either `client` \(a transport\) or `neptune`/);
});
