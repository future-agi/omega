// Mem0 migration: the import maps each id to a scope and keeps Mem0's id; every mapped call stays
// inside one user, and list() without the filter would have crossed users.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileMemoryStore, InMemoryMemoryStore } from "@omega/memory";
import { main as calls } from "./mem0-calls.ts";
import { fromMem0, importMem0, main as importMain } from "./mem0-import.ts";

const EXPORT = {
  results: [
    {
      id: "0b6d9a5e", memory: "Prefers vegetarian food", user_id: "alice",
      categories: ["food"], metadata: { source: "chat" }, created_at: "2026-03-01T10:00:00Z"
    },
    { id: "5c1e77aa", memory: "Is planning a trip to Lisbon", user_id: "alice", run_id: "trip-42" },
    { id: "9f00c3d1", memory: "Always answer in British English", agent_id: "support-bot" },
    { id: "2d4b8e10", memory: "Prefers window seats", user_id: "bob" }
  ]
};

test("the import maps user, run and agent ids to scopes and keeps Mem0's id", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-mem0-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exportFile = join(dir, "mem0-export.json");
  writeFileSync(exportFile, JSON.stringify(EXPORT));

  const { stored } = await importMain(exportFile, join(dir, "memory.json"));
  assert.deepEqual(stored.map((r) => [r.scope, r.ownerId, r.sessionId, r.agentId]), [
    ["user", "alice", undefined, undefined],
    ["session", "alice", "trip-42", undefined],
    ["agent", undefined, undefined, "support-bot"],
    ["user", "bob", undefined, undefined]
  ]);
  assert.deepEqual(stored[0]!.tags, ["food"]);
  assert.deepEqual(stored[0]!.metadata, {
    source: "chat", importedFrom: "mem0", originalId: "0b6d9a5e", originalCreatedAt: "2026-03-01T10:00:00Z"
  });

  // A restarted process reads the same file, and each query sees only its own tenant.
  const store = new FileMemoryStore(join(dir, "memory.json"));
  const alice = await store.search({ text: "Prefers food seats", scopes: ["user"], ownerId: "alice" });
  assert.deepEqual(alice.map((hit) => hit.record.content), ["Prefers vegetarian food"]);
  const trip = await store.search({ text: "trip Lisbon", scopes: ["session"], sessionId: "trip-42", ownerId: "alice" });
  assert.deepEqual(trip.map((hit) => hit.record.content), ["Is planning a trip to Lisbon"]);
  // A session record that names an owner is recalled only by a query naming the same owner.
  assert.deepEqual(await store.search({ text: "trip Lisbon", scopes: ["session"], sessionId: "trip-42" }), []);
  const bot = await store.search({ text: "English", scopes: ["agent"], agentId: "support-bot" });
  assert.equal(bot.length, 1);
  assert.equal(log.mock.calls.length, 4);
  assert.equal(log.mock.calls[2]!.arguments[0], "agent support-bot: Always answer in British English");
});

test("a bare array export is read too, and a memory with no ids becomes global", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-mem0-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "export.json"), JSON.stringify([{ id: "x", memory: "Office closes at 18:00" }]));
  const stored = await importMem0(join(dir, "export.json"), new InMemoryMemoryStore());
  assert.deepEqual(stored.map((r) => [r.scope, r.content]), [["global", "Office closes at 18:00"]]);
  assert.equal(fromMem0({ id: "y", memory: "z", agent_id: "a" }).scope, "agent");
});

test("search, get_all and delete stay inside one user", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { hits, all, receipt, left } = await calls();
  assert.deepEqual(hits.map((hit) => hit.record.ownerId), ["alice"], "search crossed users");
  assert.deepEqual(all.map((record) => record.content), ["I love hiking in the Alps"], "get_all crossed users");
  assert.ok(receipt.found && receipt.verified);
  assert.deepEqual(left.map((record) => record.ownerId), ["bob"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "search: I love hiking in the Alps",
    "get_all: I love hiking in the Alps",
    "delete: found=true verified=true"
  ]);
});
