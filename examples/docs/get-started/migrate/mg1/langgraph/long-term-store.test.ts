// The adapter stores each item as one Omega record, ranks a query through the memory store and
// refuses a secret the memory store's write gate refuses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore } from "@omega/core";
import { toLangGraphStore } from "@omega/langchain-adapter";
import { main } from "./long-term-store.ts";

test("a query recalls the matching item", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { hits, namespaces } = await main();
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.key, "diet");
  assert.equal(typeof hits[0]?.score, "number");
  assert.deepEqual(namespaces, [["memories", "user-1"]]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["recalled: diet (Avoids gluten and prefers vegetarian food)"]]);
});

test("the memory store's write gate refuses a secret and nothing is stored", async () => {
  const memory = new InMemoryMemoryStore();
  const store = toLangGraphStore(memory);
  await assert.rejects(store.put(["memories"], "key", { text: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----" }));
  assert.equal((await memory.list()).length, 0);
});
