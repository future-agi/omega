// The records survive the close: a second store over the same file recalls the invoice rule, the
// file holds the two tables the page names, and each record is stored as its exact JSON text. The
// store also meets the full conformance bar with every retrieval leg on.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createForgeEmbedder } from "@omega/core";
import {
  FileMemoryStore,
  SqliteVectorMemoryStore,
  runMemoryStoreConformance,
  seedMemoryStoreExact
} from "@omega/memory";
import { main } from "./sqlite-vector.ts";
import { main as output } from "./sqlite-vector-output.ts";

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-sqlite-vector-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a second store over the same file recalls the record", async (t) => {
  t.mock.method(console, "log", () => {});
  const file = join(tempDir(t), "omega-memory.db");
  const hits = await main(file);
  assert.deepEqual(
    hits.map((hit) => hit.record.content),
    ["Invoices above 50,000 USD need a second signature."]
  );

  const db = new DatabaseSync(file);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
  assert.deepEqual(tables.map((row) => row.name), ["omega_memory_records", "omega_memory_vectors"]);
  const rows = db.prepare("SELECT id, document FROM omega_memory_records ORDER BY seq").all();
  assert.equal(rows.length, 2);
  const first = JSON.parse(String(rows[0]!.document));
  assert.equal(String(rows[0]!.document), JSON.stringify(first), "the record is stored as its exact JSON text");
  assert.equal(first.id, rows[0]!.id);
  db.close();
});

test("the ranking is the same law the file store runs", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = tempDir(t);
  const sqliteHits = await main(join(dir, "omega-memory.db"));
  const file = new FileMemoryStore(join(dir, "memory.json"));
  await file.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.9, content: "Invoices above 50,000 USD need a second signature." });
  await file.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.4, content: "The espresso machine is descaled every March." });
  const fileHits = await file.search({ text: "Which invoices need a second signature?", scopes: ["workspace"], workspaceId: "acme" });
  assert.deepEqual(
    sqliteHits.map((hit) => [hit.score, hit.reason]),
    fileHits.map((hit) => [hit.score, hit.reason])
  );
});

test("the output script prints the ranked hit", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "11.90 Invoices above 50,000 USD need a second signature."
  ]);
});

test("SqliteVectorMemoryStore passes the conformance kit with every leg on", async (t) => {
  const dir = tempDir(t);
  let n = 0;
  const report = await runMemoryStoreConformance(
    {
      name: "sqlite-vector",
      legs: "options",
      async create(legs, bundle) {
        const store = await SqliteVectorMemoryStore.open(join(dir, `kit-${n++}.db`), legs);
        await seedMemoryStoreExact(store, bundle);
        await store.indexVectors();
        return store;
      },
      async dispose(store) {
        await (store as SqliteVectorMemoryStore).close();
      }
    },
    { embedder: createForgeEmbedder(32), graph: true, lexical: true }
  );
  assert.equal(report.verdict, "PASS", report.reasons.join("; "));
  assert.equal(report.legsMode, "full");
  assert.equal(report.canaryFired, true);
});
