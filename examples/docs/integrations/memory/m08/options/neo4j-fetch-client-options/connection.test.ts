// `url` and `database` pick the endpoint path, `username` and `password` become an HTTP Basic
// header, and `fetch` sees every request. Without a password no header is sent at all, and a server
// without the v2 Query API is named in the error.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Neo4jMemoryStore } from "@omega/memory";
import { neo4jQueryApiFetch, withGlobalFetch } from "../../stand-ins-graph.ts";
import { main } from "./connection.ts";

test("every request goes to the named database with Basic auth, through the given fetch", async () => {
  const server = neo4jQueryApiFetch();
  const sent = await withGlobalFetch(server.fetch, () => main("test-password"));

  const endpoint = "POST http://127.0.0.1:7474/db/memory/query/v2";
  assert.ok(sent.length >= 4);
  assert.ok(sent.every((line) => line === endpoint), "the custom fetch saw every request");
  const basic = `Basic ${Buffer.from("neo4j:test-password").toString("base64")}`;
  assert.ok(server.requests.every((request) => request.authorization === basic));
  assert.deepEqual([...server.databases.keys()], ["memory"]);
  assert.equal(server.databases.get("memory")!.records.length, 1);
});

test("a username without a password sends no Authorization header", async () => {
  const server = neo4jQueryApiFetch();
  await withGlobalFetch(server.fetch, async () => {
    const store = await Neo4jMemoryStore.open({ neo4j: { username: "neo4j" } });
    await store.close();
  });
  assert.ok(server.requests.length > 0);
  assert.ok(server.requests.every((request) => request.authorization === undefined));
  assert.ok(server.requests.every((request) => request.url === "http://127.0.0.1:7474/db/neo4j/query/v2"));
});

test("a server without the v2 Query API fails open with a named error", async () => {
  const oldServer = (async () => new Response("", { status: 404 })) as typeof fetch;
  await assert.rejects(
    Neo4jMemoryStore.open({ neo4j: { url: "http://127.0.0.1:7474", fetch: oldServer } }),
    /no v2 Query API at \/db\/neo4j\/query\/v2; this driver requires Neo4j 5\.23\+/
  );
});
