// Each filter field selects the entries the page says; limit keeps the newest matches; an entry
// with no actor never matches an actor filter.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./log.ts";

test("each field narrows the operation log as documented", async () => {
  const result = await main();
  assert.deepEqual(result.all, ["record.put", "record.put", "record.delete", "block.create", "link.create"]);
  assert.deepEqual(result.puts, ["record.put", "record.put"]);
  assert.deepEqual(result.byBot, ["record.put", "block.create"], "the un-attributed put and link are left out");
  assert.deepEqual(result.byGrace, ["record.delete"]);
  assert.deepEqual(result.aboutDropped, ["record.put", "record.delete"]);
  assert.deepEqual(result.aboutBlock, ["block.create"], "the link entry carries only the link id");
  assert.deepEqual(result.aboutLink, ["link.create"]);
  assert.deepEqual(result.lastTwo, ["block.create", "link.create"]);
  assert.equal(result.lastPut, result.droppedId, "limit applies after kind, and keeps the newest");
});

test("limit: 0 returns nothing", async () => {
  const { InMemoryMemoryStore } = await import("@omega/memory");
  const store = new InMemoryMemoryStore();
  await store.put({ scope: "global", content: "x", tags: [], importance: 0.5 });
  assert.deepEqual(await store.listOperations({ limit: 0 }), []);
});
