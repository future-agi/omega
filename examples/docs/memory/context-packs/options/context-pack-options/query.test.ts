// query is recorded on the pack and is part of the version fingerprint: the same results under a
// different query get a different version id; the same query gets the same id.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./query.ts";

test("query changes the pack's version id, and only the query", async () => {
  const { unnamed, named, again } = await main();
  assert.equal(unnamed.query, "");
  assert.equal(named.query, "refund");
  assert.notEqual(unnamed.version.id, named.version.id);
  assert.equal(named.version.id, again.version.id);
  assert.deepEqual(named.entries.map((entry) => entry.citation), unnamed.entries.map((entry) => entry.citation));
});
