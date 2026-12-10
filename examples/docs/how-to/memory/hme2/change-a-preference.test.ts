// A changed preference replaces the held one: the next run recalls only the new value and the model
// is shown only that. Without the delete, both values are recalled. Another user's preference with
// the same key is left alone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore } from "@omega/memory";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main, setPreference } from "./change-a-preference.ts";

const MODEL = "openai:gpt-4o-mini";
const WINDOW = "Seat preference: a window seat on every flight.";
const AISLE = "Seat preference: an aisle seat on every flight.";
const QUERY = { text: "Book me a seat on Friday's flight to Oslo.", scopes: ["user" as const] };

test("after a change, the run recalls only the new value, and the model is shown only it", async () => {
  const exchanges = [
    replyExchange(MODEL, { id: "01", text: "Booked an aisle seat on Friday's flight to Oslo." })
  ];
  const { result: { store, result }, requests } = await withReplay({ exchanges }, () => main());
  assert.deepEqual(result.memoriesRecalled?.map((record) => record.content), [AISLE]);
  assert.match(requests[0]!.view.system, /an aisle seat on every flight/);
  assert.doesNotMatch(requests[0]!.view.system, /window/);
  const held = (await store.list("user")).map((record) => [record.content, record.tags]);
  assert.deepEqual(held, [[AISLE, ["profile", "preference:seat"]]]);
});

test("without the delete, put adds a record and both values are recalled", async () => {
  const store = new InMemoryMemoryStore();
  for (const content of [WINDOW, AISLE]) {
    await store.put({ scope: "user", ownerId: "alice", tags: [], importance: 0.8, content });
  }
  const hits = await store.search({ ...QUERY, ownerId: "alice" });
  assert.deepEqual(hits.map((hit) => hit.record.content).sort(), [AISLE, WINDOW].sort());
});

test("the change touches only this user's record for this key", async () => {
  const store = new InMemoryMemoryStore();
  await setPreference(store, "alice", "seat", WINDOW);
  await setPreference(store, "alice", "meal", "Meal preference: vegetarian meals only.");
  await setPreference(store, "bob", "seat", WINDOW);
  await setPreference(store, "alice", "seat", AISLE);
  const left = (await store.list("user")).map((record) => [record.ownerId, record.content]).sort();
  assert.deepEqual(left, [
    ["alice", "Meal preference: vegetarian meals only."],
    ["alice", AISLE],
    ["bob", WINDOW]
  ]);
  const bob = await store.search({ ...QUERY, ownerId: "bob" });
  assert.deepEqual(bob.map((hit) => hit.record.content), [WINDOW]);
});
