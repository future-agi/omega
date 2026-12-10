// The record that matches two query words ranks first; another user gets nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore } from "@omega/memory";
import { main } from "./quickstart.ts";

test("recall ranks the best match first", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const results = await main();
  assert.equal(results[0]!.record.content, "Alice prefers dark mode in every editor.");
  assert.equal(results.length, 3);
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.match(lines[0]!, /^\d+\.\d\d Alice prefers dark mode in every editor\.$/);
  const scores = lines.map((line) => Number(line.split(" ")[0]));
  assert.ok(scores[0]! > scores[1]! && scores[1]! > scores[2]!, "no ties, so the order is stable");
  assert.match(lines[1]!, /deadline/, "at one matching word each, the more important record ranks higher");
});

test("a query for another user recalls none of Alice's records", async () => {
  const store = new InMemoryMemoryStore();
  await store.put({ scope: "user", ownerId: "alice", content: "Alice prefers dark mode.", tags: [], importance: 0.5 });
  assert.deepEqual(await store.search({ text: "dark mode", scopes: ["user"], ownerId: "bob" }), []);
});
