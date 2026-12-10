// `database` hands the store your handle and close() leaves it open; a path-opened handle belongs
// to the store. `timeoutMs` bounds how long a write waits on another connection's lock.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { main } from "./database-and-timeout.ts";

test("an injected handle stays open; a path-opened one is the store's", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-sqlite-handle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "omega-memory.db");
  const { owned, db, rows } = await main(file);

  assert.deepEqual({ ...rows }, { n: 1 }, "the shared store wrote through the injected handle");
  assert.doesNotThrow(() => db.prepare("SELECT 1").get(), "close() left the injected handle open");

  const journal = new DatabaseSync(file).prepare("PRAGMA journal_mode").get();
  assert.equal(journal?.journal_mode, "wal", "a path-opened handle runs in WAL mode");

  // Another connection holds the write lock: the owned store's write waits timeoutMs (250), then fails.
  const locker = new DatabaseSync(file);
  locker.exec("BEGIN IMMEDIATE");
  const started = Date.now();
  await assert.rejects(
    owned.put({ scope: "global", content: "blocked", tags: [], importance: 0.5 }),
    /locked/
  );
  const waited = Date.now() - started;
  assert.ok(waited >= 200 && waited < 3000, `waited ${waited} ms`);
  locker.exec("ROLLBACK");
  locker.close();

  await owned.close();
  await assert.rejects(
    owned.put({ scope: "global", content: "after close", tags: [], importance: 0.5 }),
    /not open/,
    "close() closed the handle the store opened"
  );
  db.close();
});
