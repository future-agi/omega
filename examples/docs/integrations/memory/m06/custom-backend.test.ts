// The custom-backend page's three examples: the four-method skeleton ranks exactly like the
// built-in store, lists and deletes only what the caller may see, and meets the base-only bar; the
// SQLite backend reaches a record one hop away; and the SQLite backend passes the full conformance
// kit, stored-vector falsifier and identity arms included.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createForgeEmbedder } from "@omega/core";
import { InMemoryMemoryStore, runMemoryStoreConformance, seedMemoryStoreExact } from "@omega/memory";
import { JsonRowsMemoryStore, main as skeleton } from "./custom-backend.ts";
import { NotesSqliteStore, main as sqlite } from "./custom-backend-sqlite.ts";
import { main as conformance } from "./custom-backend-conformance.ts";

test("the skeleton admits only the caller's records and ranks like InMemoryMemoryStore", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const hits = await skeleton();
  assert.deepEqual(hits.map((hit) => hit.record.ownerId), ["ana"], "Ben's record is never admitted");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["5.60 Ana wants invoices sent by email."]);

  const reference = new InMemoryMemoryStore({ embedder: null, lexical: null });
  const note = { scope: "user" as const, ownerId: "ana", tags: [] };
  await reference.put({ ...note, content: "Ana wants invoices sent by email.", importance: 0.6 });
  await reference.put({ ...note, content: "Ana's invoices go to the finance inbox.", importance: 0.4 });
  const store = new JsonRowsMemoryStore();
  for (const record of await reference.list()) await store.putExact(record);
  const query = { text: "Where do Ana's invoices go?", scopes: ["user" as const], ownerId: "ana" };
  assert.equal(JSON.stringify(await store.search(query)), JSON.stringify(await reference.search(query)));
});

test("the skeleton lists and deletes for a caller only what that caller may see", async () => {
  const store = new JsonRowsMemoryStore();
  const note = { scope: "user" as const, tags: [], importance: 0.6 };
  const ana = await store.put({ ...note, ownerId: "ana", orgId: "acme", content: "Ana wants invoices sent by email." });
  const ben = await store.put({ ...note, ownerId: "ben", orgId: "globex", content: "Ben wants invoices sent by post." });
  const asBen = { identity: { ownerId: "ben", orgId: "globex" } };

  assert.deepEqual((await store.list(undefined, asBen)).map((record) => record.id), [ben.id]);
  assert.deepEqual(await store.list(undefined, { identity: {} }), [], "an empty identity sees no user record");
  assert.equal(await store.delete(ana.id, asBen), false, "Ben cannot delete Ana's record");
  assert.equal(await store.delete("mem_unknown", asBen), false, "the answer an unknown id gets");
  assert.equal((await store.list()).length, 2, "Ana's record is still there");
  assert.equal(await store.delete(ben.id, asBen), true);
  assert.deepEqual((await store.list()).map((record) => record.id), [ana.id], "a call without an identity sees every tenant");
});

test("the skeleton meets the base-only conformance bar", async () => {
  const report = await runMemoryStoreConformance(
    {
      name: "json-rows",
      legs: "none",
      async create(_legs, bundle) {
        const store = new JsonRowsMemoryStore();
        await seedMemoryStoreExact(store, bundle);
        return store;
      }
    },
    { embedder: createForgeEmbedder(32) }
  );
  assert.equal(report.verdict, "PASS-BASE-ONLY", report.reasons.join("; "));
  assert.equal(report.canaryFired, true);
  assert.deepEqual(
    report.arms.filter((arm) => arm.arm.startsWith("identity")).map((arm) => [arm.arm, arm.ok]),
    [["identity-alive-list", true], ["identity-alive-delete", true], ["identity-list", true], ["identity-delete", true]]
  );
});

test("the SQLite backend reaches the schedule record through the graph leg", async (t) => {
  t.mock.method(console, "log", () => {});
  // An embedder whose vectors carry no signal, so the lexical and graph legs decide the order.
  const hits = await sqlite({ id: "flat", embed: () => [0, 0] });
  assert.deepEqual(hits.map((hit) => hit.record.content), [
    "Marisol owns the ledger reconciliation.",
    "The ledger reconciliation moved to the week of 9 March."
  ]);
  assert.deepEqual(hits.map((hit) => hit.score.toFixed(2)), ["11.50", "4.60"]);
  assert.match(hits[1]?.reason ?? "", /1 hop away via "ledger reconciliation"/);
});

test("indexVectors stores one row per record in the embedder's space and skips degraded vectors", async () => {
  const db = new DatabaseSync(":memory:");
  let fail = false;
  const store = new NotesSqliteStore(db, {
    embedder: {
      id: "flaky-v1",
      embed: () => [1, 0],
      embedMany: async (texts) => texts.map(() => ({ vector: [1, 0], ...(fail ? { degraded: true } : {}) }))
    }
  });
  await store.put({ scope: "global", content: "first", tags: [], importance: 0.5 });
  assert.equal(await store.indexVectors(), 1);
  await store.put({ scope: "global", content: "second", tags: [], importance: 0.5 });
  fail = true;
  assert.equal(await store.indexVectors(), 0, "a degraded vector is not stored");
  const rows = db.prepare("SELECT space, COUNT(*) AS n FROM vectors GROUP BY space").all();
  assert.deepEqual(rows.map((row) => ({ ...row })), [{ space: "flaky-v1", n: 1 }]);
  db.close();
});

test("the SQLite backend passes the full conformance kit, stored-vector arm included", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const report = await conformance();
  assert.equal(report.verdict, "PASS", report.reasons.join("; "));
  assert.equal(report.legsMode, "full");
  assert.equal(report.canaryFired, true);
  assert.deepEqual(
    report.arms.map((arm) => [arm.arm, arm.ok]),
    [
      ["legs-alive-embedding", true],
      ["legs-alive-graph", true],
      ["legs-alive-lexical", true],
      ["legs-alive-gist", true],
      ["legs-alive-selector", true],
      ["base", true],
      ["gist", true],
      ["selector", true],
      ["F-seed-perturb", true],
      ["F-embed-perturb-1e-9", true],
      ["F-stored-perturb", true],
      ["identity-alive-list", true],
      ["identity-alive-delete", true],
      ["identity-list", true],
      ["identity-delete", true]
    ]
  );
  assert.deepEqual(
    report.worlds.map((world) => [world.world, world.leaks]),
    [["REAL", 0], ["CANARY", 24], ["CLAMP", 0]]
  );
  assert.equal(log.mock.calls[0]?.arguments[0], "verdict PASS (legs: full)");
});

test("a backend that ranks on its own drifts from the shared law, and the kit says FAIL", async () => {
  const report = await runMemoryStoreConformance(
    {
      name: "own-ranking",
      legs: "none",
      async create(_legs, bundle) {
        const store = new JsonRowsMemoryStore();
        await seedMemoryStoreExact(store, bundle);
        // A store that sorts by importance instead of calling the shared scorer.
        return {
          put: (input) => store.put(input),
          list: (scope, options) => store.list(scope, options),
          delete: (id, options) => store.delete(id, options),
          search: async (query) => (await store.search(query)).sort((a, b) => b.record.importance - a.record.importance)
        };
      }
    },
    { embedder: createForgeEmbedder(32) }
  );
  assert.equal(report.verdict, "FAIL");
  assert.deepEqual(report.reasons, ["arm base expected identical and observed different"]);
});
