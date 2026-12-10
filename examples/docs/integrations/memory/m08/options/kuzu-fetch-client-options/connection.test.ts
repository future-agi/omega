// `url` is where every `POST /cypher` goes, `authorization` is sent verbatim as the Authorization
// header, and `fetch` sees every request. Without `authorization` no header is sent, and a 400 from
// the server fails the call with the server's error text.
import assert from "node:assert/strict";
import { test } from "node:test";
import { KuzuMemoryStore } from "@omega/memory";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { kuzuStandIn } from "../../stand-ins-kuzu.ts";
import { main } from "./connection.ts";

test("every request carries the header, through the given fetch", async () => {
  const server = kuzuStandIn();
  const sent = await withGlobalFetch(server.fetch, () => main("token-for-tests"));

  assert.ok(sent.length >= 4);
  assert.ok(sent.every((line) => line === "POST http://127.0.0.1:8000/cypher"));
  assert.ok(server.requests.every((request) => request.authorization === "Bearer token-for-tests"));
});

test("without authorization no header is sent", async () => {
  const server = kuzuStandIn();
  await withGlobalFetch(server.fetch, async () => (await KuzuMemoryStore.open()).close());
  assert.ok(server.requests.every((request) => request.authorization === undefined));
});

test("a server error fails the call with the server's message", async () => {
  const refusing = (async () => Response.json({ error: "Binder exception: nope" }, { status: 400 })) as typeof fetch;
  await assert.rejects(KuzuMemoryStore.open({ kuzu: { fetch: refusing } }), /kuzu POST \/cypher -> 400: Binder exception: nope/);
});
