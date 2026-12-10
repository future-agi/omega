// username and password are sent as HTTP Basic on every request, the distribution check included;
// without them no Authorization header is sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startSearchStandIn } from "../../search-stand-in.ts";
import { main } from "./connection.ts";
import { http, liveSkip } from "../../../m07/live-server.ts";

test("HTTP Basic on every request", async (t) => {
  const basic = `Basic ${Buffer.from("admin:test-only-password").toString("base64")}`;
  const server = await startSearchStandIn({ distribution: "opensearch", authorization: basic });
  t.after(() => server.close());
  process.env.OPENSEARCH_PASSWORD = "test-only-password";
  t.after(() => delete process.env.OPENSEARCH_PASSWORD);
  const records = await main(server.url);
  assert.deepEqual(records.map((record) => record.content), ["Index snapshots go to the backups bucket."]);
  assert.ok(server.requests.every((request) => request.headers.authorization === basic));
});

test("without a password no Authorization header is sent", async (t) => {
  const server = await startSearchStandIn({ distribution: "opensearch" });
  t.after(() => server.close());
  await main(server.url);
  assert.ok(server.requests.every((request) => request.headers.authorization === undefined));
});

// Live: OpenSearch with its security plugin on and plain HTTP (the plugin's demo certificates still
// secure the transport layer), for example
//   docker run -d --name omega-opensearch-secured -p 9201:9200 -m 1g -e discovery.type=single-node \
//     -e OPENSEARCH_INITIAL_ADMIN_PASSWORD='Choose-a-str0ng-password' -e plugins.security.ssl.http.enabled=false \
//     -e OPENSEARCH_JAVA_OPTS="-Xms512m -Xmx512m" opensearchproject/opensearch:2.19.0
//   OMEGA_TEST_OPENSEARCH_SECURED_URL=http://127.0.0.1:9201 OMEGA_TEST_OPENSEARCH_SECURED_PASSWORD='Choose-a-str0ng-password' \
//     node scripts/docs/run-snippets.mjs --only open-search-store-options/connection
test(
  "live: a cluster with the security plugin on refuses the example without a password and accepts the admin user",
  { skip: liveSkip("OMEGA_TEST_OPENSEARCH_SECURED_URL", "OpenSearch with the security plugin on; the admin password in OMEGA_TEST_OPENSEARCH_SECURED_PASSWORD") },
  async (t) => {
    const url = process.env.OMEGA_TEST_OPENSEARCH_SECURED_URL!.replace(/\/$/, "");
    const password = process.env.OMEGA_TEST_OPENSEARCH_SECURED_PASSWORD ?? "";
    const basic = { authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}` };
    const { status } = await http("GET", `${url}/`, undefined, [401]);
    assert.equal(status, 401, `${url} answers without credentials; turn the security plugin on`);
    const indices = ["omega_memory_records", "omega_memory_vectors"];
    for (const name of indices) {
      const { status: found } = await http("HEAD", `${url}/${name}`, undefined, [404], basic);
      assert.equal(found, 404, `${name} already exists on ${url}; use an empty cluster`);
    }
    t.after(async () => {
      delete process.env.OPENSEARCH_PASSWORD;
      for (const name of indices) await http("DELETE", `${url}/${name}`, undefined, [404], basic);
    });
    delete process.env.OPENSEARCH_PASSWORD;

    await assert.rejects(main(url), /-> 401/, "no password: the distribution check is refused");
    process.env.OPENSEARCH_PASSWORD = password;
    const records = await main(url);
    assert.deepEqual(records.map((record) => record.content), ["Index snapshots go to the backups bucket."]);
  }
);
