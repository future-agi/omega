// `username` and `password` become `AUTH` and `database` becomes `SELECT`, both before the first
// command; the graph then lives in database 2. Without a password no AUTH is sent at all, even with
// a username.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FalkorDbMemoryStore } from "@omega/memory";
import { startFalkorStandIn } from "../../stand-ins-falkor.ts";
import { main } from "./connection.ts";

test("AUTH and SELECT come first, and the graph lands in the selected database", async (t) => {
  const server = await startFalkorStandIn();
  t.after(() => server.close());
  const listed = await main("test-password", server.port);

  assert.deepEqual(listed, ["Keep all receipts."]);
  assert.deepEqual(server.commands.slice(0, 3), [
    ["AUTH", "omega", "test-password"],
    ["SELECT", "2"],
    ["GRAPH.CONFIG", "GET", "RESULTSET_SIZE"]
  ]);
  assert.equal(server.graphs.get(2)!.get("omega_memory")!.records.length, 1);
  assert.equal(server.graphs.get(0), undefined);
});

test("a username without a password sends no AUTH", async (t) => {
  const server = await startFalkorStandIn();
  t.after(() => server.close());
  const store = await FalkorDbMemoryStore.open({ redis: { port: server.port, username: "omega" } });
  await store.close();
  assert.equal(server.commands.some(([name]) => name === "AUTH"), false);
});
