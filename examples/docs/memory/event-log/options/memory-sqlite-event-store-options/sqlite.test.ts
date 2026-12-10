import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createMemoryEventLog, createMemoryScopeRef, createMemorySqliteEventStore } from "@omega/memory";
import { main } from "./sqlite.ts";

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const producer = { id: "desk", source: "user" } as const;

test("databasePath holds the log; timeoutMs bounds the wait for a locked database", async () => {
  const databasePath = join(mkdtempSync(join(tmpdir(), "omega-docs-")), "m.db");
  const started = Date.now();
  const result = await main(databasePath);
  const elapsed = Date.now() - started;
  assert.match(result.blocked, /database is locked/);
  assert.ok(elapsed >= 240 && elapsed < 5000, `the locked write waited ${elapsed} ms`);
  assert.deepEqual(result.stored, ["Ada prefers email."], "the refused event never reached the file");
  assert.equal(result.chainOk, true, "reopening after the failure leaves an intact chain");
  const rows = new DatabaseSync(databasePath).prepare("SELECT kind, scope_id FROM omega_memory_events").all();
  assert.deepEqual(rows.map((row) => ({ ...row })), [{ kind: "observe", scope_id: "user:ada" }]);
});

test("a refused event never enters the open log, so the next append keeps the chain intact", () => {
  const databasePath = join(mkdtempSync(join(tmpdir(), "omega-docs-")), "m.db");
  const log = createMemoryEventLog({ eventStore: createMemorySqliteEventStore({ databasePath, timeoutMs: 100 }) });
  log.append({ kind: "observe", scope, producer, content: { text: "first" } });

  const other = new DatabaseSync(databasePath);
  other.exec("BEGIN IMMEDIATE"); // another connection holds the write lock
  const started = Date.now();
  assert.throws(() => log.append({ kind: "observe", scope, producer, content: { text: "blocked" } }), /locked/);
  const waited = Date.now() - started;
  assert.ok(waited >= 90 && waited < 2000, `waited ${waited} ms`);
  assert.equal(log.list().length, 1);
  other.exec("ROLLBACK");
  other.close();

  // The refused event is absent; the next append uses the next contiguous seq without reopening.
  const after = log.append({ kind: "observe", scope, producer, content: { text: "after" } });
  assert.equal(after.seq, 1);
  assert.deepEqual(log.list().map((event) => event.seq), [0, 1]);
  log.close?.();
  const reopened = createMemoryEventLog({ eventStore: createMemorySqliteEventStore({ databasePath }) });
  assert.equal(reopened.list().length, 2);
  assert.deepEqual(reopened.list().map((event) => event.content?.text), ["first", "after"]);
  assert.deepEqual(reopened.verifyChain(), { ok: true, checkedEvents: 2 });
  reopened.close?.();
});

test("an empty databasePath is refused", () => {
  assert.throws(() => createMemorySqliteEventStore({ databasePath: " " }), { code: "MEV_INVALID_PERSISTENCE" });
});
