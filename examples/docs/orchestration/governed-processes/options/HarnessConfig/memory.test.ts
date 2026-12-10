// By default the harness's memory log quarantines a corrupt line and loads the rest; with
// memory.strictLoad the boot fails with MEV_CORRUPT_PERSISTENCE; sqliteEventLogPath replaces the
// memory/events.jsonl file with a SQLite database.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { main } from "./memory.ts";

test("a corrupt line is quarantined by default, refused under strictLoad, and SQLite replaces the file", async () => {
  const result = await main();
  rmSync(result.root, { recursive: true, force: true });
  assert.equal(result.loaded, 1);
  assert.equal(result.quarantined, 1);
  assert.equal(result.strictError, "MEV_CORRUPT_PERSISTENCE");
  assert.deepEqual(result.inSqlite, { database: true, jsonl: false });
});
