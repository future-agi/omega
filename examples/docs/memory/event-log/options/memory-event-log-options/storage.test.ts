import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMemoryEventLog, createMemoryScopeRef } from "@omega/memory";
import { main } from "./storage.ts";

test("filePath and eventStore persist; neither keeps memory only; both is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-"));
  const result = await main(dir);

  assert.equal(result.fromFile, 1, "the JSONL log reloads its event");
  assert.equal(result.fromSqlite, 1, "the SQLite log reloads its event");
  assert.equal(result.inMemoryReport, undefined, "an in-memory log has no load report");
  assert.equal(result.both, "MEV_INVALID_PERSISTENCE");
  assert.ok(existsSync(join(dir, "events.jsonl")));
  assert.ok(existsSync(join(dir, "events.db")));
  // No vector sidecar is written until a recall caches a vector.
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes("vectors")), []);
});

test("filePath's missing directory is created owner-only on the first append", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-"));
  const log = createMemoryEventLog({ filePath: join(dir, "missing", "events.jsonl") });
  const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
  log.append({ kind: "observe", scope, producer: { id: "p", source: "user" }, content: { text: "x" } });
  assert.ok(existsSync(join(dir, "missing", "events.jsonl")));
  if (process.platform !== "win32") {
    assert.equal(statSync(join(dir, "missing")).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, "missing", "events.jsonl")).mode & 0o777, 0o600);
  }
});
