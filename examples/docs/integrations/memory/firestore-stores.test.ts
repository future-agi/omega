/// <reference lib="dom.iterable" />
// The Firestore stores example against a stand-in client: no network and no Google package.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeFirestore, main } from "./firestore-stores.ts";

test("a turn is appended and loaded, a run is saved and listed, and clear empties the thread", async () => {
  const client = new FakeFirestore();
  const result = await main(client);
  assert.deepEqual(result.history.map((message) => message.content), ["Where is my order?", "It ships today."]);
  assert.deepEqual(result.waiting, ["run-1"]);
  assert.deepEqual(result.afterClear, []);
  const paths = [...client.docs.keys()];
  assert.equal(paths.length, 1, "only the run document is left");
  assert.match(paths[0]!, /^omega_workflow_runs\/[0-9a-f]{64}$/u);
});

test("the stored thread documents use hashed ids and a head count", async () => {
  const client = new FakeFirestore();
  const { FirestoreThreadStore } = await import("@omega/core");
  await new FirestoreThreadStore({ client }).append("support-42", [{ role: "user", content: "hi" }]);
  const paths = [...client.docs.keys()].sort();
  assert.equal(paths.length, 2);
  assert.match(paths[0]!, /^omega_threads\/[0-9a-f]{64}$/u);
  assert.match(paths[1]!, /^omega_threads\/[0-9a-f]{64}\/messages\/000000000001$/u);
  assert.deepEqual(client.docs.get(paths[0]!), { seq: 1 });
});
