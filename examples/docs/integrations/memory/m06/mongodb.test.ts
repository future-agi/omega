// The MongoDB example against a stand-in OP_MSG server: the real driver, the real wire client and
// its BSON codec run unchanged. Records land as exact JSON strings in `omega_memory_records`, and a
// store opened later learns their order back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MongoDbMemoryStore } from "@omega/memory";
import { main } from "./mongodb.ts";
import { startMongoStandIn } from "./mongodb-stand-in.ts";
import { pageOutputAfter } from "../live-output.ts";

test("the example stores two records and recalls the meeting preference", async (t) => {
  const server = await startMongoStandIn();
  t.after(() => server.close());
  const log = t.mock.method(console, "log", () => {});
  const hits = await main({ mongo: { host: "127.0.0.1", port: server.port } });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), pageOutputAfter("docs/public-docs/integrations/memory/mongodb.md", "examples/docs/integrations/memory/m06/mongodb.ts"), "prints what the page shows");

  assert.equal(hits[0]?.record.content, "Dana prefers meetings after 10:00.");
  const collections = server.databases.get("omega_memory")!;
  assert.deepEqual([...collections.keys()], ["omega_memory_records"], "no embedder, so no vectors");
  const docs = collections.get("omega_memory_records")!;
  const stored = docs.find((doc) => doc._id === hits[0]!.record.id)!;
  assert.equal(stored.record, JSON.stringify(hits[0]!.record), "stored as its exact JSON text");
  assert.deepEqual(docs.map((doc) => doc.seq), [1, 2]);
  assert.equal(server.commands[0]?.name, "hello");
});

test("a store opened later learns the order of existing records", async (t) => {
  const server = await startMongoStandIn();
  t.after(() => server.close());
  t.mock.method(console, "log", () => {});
  await main({ mongo: { port: server.port } });
  const reopened = await MongoDbMemoryStore.open({ mongo: { port: server.port } });
  const next = await reopened.put({ scope: "global", content: "third", tags: [], importance: 0.5 });
  const docs = server.databases.get("omega_memory")!.get("omega_memory_records")!;
  assert.equal(docs.find((doc) => doc._id === next.id)?.seq, 3);
  await reopened.close();
});
