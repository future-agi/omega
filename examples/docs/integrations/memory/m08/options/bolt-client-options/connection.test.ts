// `host` and `port` pick the server; `username` and `password` go in HELLO as the basic scheme;
// `userAgent` is announced in HELLO; `connectTimeoutMs` bounds the wait for the handshake reply.
// A username without a password sends the scheme `none`. A server that answers Bolt 5 is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemgraphMemoryStore } from "@omega/memory";
import { createCypherGraphStandIn, startBoltStandIn } from "../../stand-ins-graph.ts";
import { main } from "./connection.ts";

test("HELLO carries the credentials and the user agent", async (t) => {
  const server = await startBoltStandIn(createCypherGraphStandIn());
  t.after(() => server.close());
  const listed = await main("test-password", server.port);

  assert.deepEqual(listed, ["Keep all receipts."]);
  assert.deepEqual(server.hellos, [
    { user_agent: "support-bot/2.3", scheme: "basic", principal: "memgraph", credentials: "test-password" }
  ]);
});

test("a server that never answers the handshake fails open after connectTimeoutMs", async (t) => {
  const server = await startBoltStandIn(createCypherGraphStandIn(), { silent: true });
  t.after(() => server.close());
  const started = Date.now();
  await assert.rejects(
    MemgraphMemoryStore.open({ memgraph: { port: server.port, connectTimeoutMs: 150 } }),
    /memgraph: no Bolt handshake reply/
  );
  const waited = Date.now() - started;
  assert.ok(waited >= 140 && waited < 2_000, `waited ${waited} ms`);
});

test("a server that negotiates Bolt 5 is refused at open", async (t) => {
  const server = await startBoltStandIn(createCypherGraphStandIn(), { version: [5, 0] });
  t.after(() => server.close());
  await assert.rejects(
    MemgraphMemoryStore.open({ memgraph: { port: server.port } }),
    /the server negotiated Bolt 5\.0; this bounded client implements 4\.x only/
  );
  assert.deepEqual(server.hellos, [], "no HELLO is sent to a Bolt 5 server");
});

test("a username without a password sends the scheme none", async (t) => {
  const server = await startBoltStandIn(createCypherGraphStandIn());
  t.after(() => server.close());
  const store = await MemgraphMemoryStore.open({ memgraph: { port: server.port, username: "memgraph" } });
  await store.close();
  assert.deepEqual(server.hellos, [{ user_agent: "omega-memory/1.0", scheme: "none" }]);
});
