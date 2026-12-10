// apiKey is sent as `Authorization: ApiKey …`; username and password as HTTP Basic; the API key
// wins when both are set; and `url` is where every request goes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startSearchStandIn } from "../../search-stand-in.ts";
import { main } from "./connection.ts";
import { http, liveSkip } from "../../../m07/live-server.ts";

function env(t: { after(fn: () => void): void }, values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) process.env[key] = value;
  t.after(() => {
    for (const key of Object.keys(values)) delete process.env[key];
  });
}

test("an API key is sent as ApiKey on every request", async (t) => {
  const server = await startSearchStandIn({ authorization: "ApiKey test-only-key" });
  t.after(() => server.close());
  env(t, { ELASTIC_API_KEY: "test-only-key" });
  const records = await main(server.url);
  assert.deepEqual(records.map((record) => record.content), ["Snapshots are kept for 30 days."]);
  assert.ok(server.requests.every((request) => request.headers.authorization === "ApiKey test-only-key"));
});

test("a username and password are sent as HTTP Basic", async (t) => {
  const basic = `Basic ${Buffer.from("elastic:test-only-password").toString("base64")}`;
  const server = await startSearchStandIn({ authorization: basic });
  t.after(() => server.close());
  env(t, { ELASTIC_PASSWORD: "test-only-password" });
  await main(server.url);
  assert.ok(server.requests.every((request) => request.headers.authorization === basic));
});

test("with both set the API key wins; with neither, no Authorization header", async (t) => {
  const server = await startSearchStandIn();
  t.after(() => server.close());
  env(t, { ELASTIC_API_KEY: "k", ELASTIC_PASSWORD: "p" });
  await main(server.url);
  assert.ok(server.requests.every((request) => request.headers.authorization === "ApiKey k"));
  delete process.env.ELASTIC_API_KEY;
  delete process.env.ELASTIC_PASSWORD;
  const open = await startSearchStandIn();
  t.after(() => open.close());
  await main(open.url);
  assert.ok(open.requests.every((request) => request.headers.authorization === undefined));
});

// Live: a cluster with security on and plain HTTP, for example
//   docker run -d --name omega-elasticsearch-secured -p 9201:9200 -m 1g \
//     -e discovery.type=single-node -e xpack.security.enabled=true -e xpack.security.http.ssl.enabled=false \
//     -e ELASTIC_PASSWORD=choose-a-password -e ES_JAVA_OPTS="-Xms512m -Xmx512m" elasticsearch:8.15.3
//   OMEGA_TEST_ELASTIC_SECURED_URL=http://127.0.0.1:9201 OMEGA_TEST_ELASTIC_SECURED_PASSWORD=choose-a-password \
//     node scripts/docs/run-snippets.mjs --only elastic-store-options/connection
// The test creates an API key with the elastic user's password, and invalidates it at the end.
test(
  "live: a secured cluster refuses the example without credentials and accepts a password or an API key",
  { skip: liveSkip("OMEGA_TEST_ELASTIC_SECURED_URL", "Elasticsearch with xpack.security.enabled=true; the elastic user's password in OMEGA_TEST_ELASTIC_SECURED_PASSWORD") },
  async (t) => {
    const url = process.env.OMEGA_TEST_ELASTIC_SECURED_URL!.replace(/\/$/, "");
    const password = process.env.OMEGA_TEST_ELASTIC_SECURED_PASSWORD ?? "";
    const basic = { authorization: `Basic ${Buffer.from(`elastic:${password}`).toString("base64")}` };
    const { status } = await http("GET", `${url}/`, undefined, [401]);
    assert.equal(status, 401, `${url} answers without credentials; start it with xpack.security.enabled=true`);
    const indices = ["omega_memory_records", "omega_memory_vectors"];
    const dropIndices = async () => {
      for (const name of indices) await http("DELETE", `${url}/${name}`, undefined, [404], basic);
    };
    for (const name of indices) {
      const { status: found } = await http("HEAD", `${url}/${name}`, undefined, [404], basic);
      assert.equal(found, 404, `${name} already exists on ${url}; use an empty cluster`);
    }
    t.after(dropIndices);
    delete process.env.ELASTIC_API_KEY;
    delete process.env.ELASTIC_PASSWORD;

    await assert.rejects(main(url), /-> 401/, "no credentials: the first request is refused");

    env(t, { ELASTIC_PASSWORD: password });
    const viaPassword = await main(url);
    assert.deepEqual(viaPassword.map((record) => record.content), ["Snapshots are kept for 30 days."]);
    delete process.env.ELASTIC_PASSWORD;
    await dropIndices();

    const key = (await http("POST", `${url}/_security/api_key`, { name: "omega-docs-live-test" }, [], basic)).json as {
      id: string;
      encoded: string;
    };
    t.after(async () => {
      await http("DELETE", `${url}/_security/api_key`, { ids: [key.id] }, [], basic);
    });
    env(t, { ELASTIC_API_KEY: key.encoded });
    const viaApiKey = await main(url);
    assert.deepEqual(viaApiKey.map((record) => record.content), ["Snapshots are kept for 30 days."]);
  }
);
