import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMemoryPostgresEventStore } from "@omega/memory";
import { main } from "./psql.ts";

/** A stand-in `psql` that records its arguments, PGPASSWORD and stdin, and returns no rows. */
function fakePsql(dir: string) {
  const record = join(dir, "calls.jsonl");
  const command = join(dir, "psql");
  writeFileSync(
    command,
    `#!${process.execPath}
const fs = require("node:fs");
const stdin = fs.readFileSync(0, "utf8");
const call = { argv: process.argv.slice(2), password: process.env.PGPASSWORD ?? null, stdin };
fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify(call) + "\\n");
`
  );
  chmodSync(command, 0o755);
  const calls = () =>
    readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line) as {
      argv: string[];
      password: string | null;
      stdin: string;
    });
  return { command, calls };
}

test("one psql per statement; the password travels in PGPASSWORD; schema and table name the table", async () => {
  const psql = fakePsql(mkdtempSync(join(tmpdir(), "omega-docs-")));
  const appended = await main("postgres://omega:s3cret@db.internal:5432/memory", psql.command);
  assert.equal(appended, 1);

  const calls = psql.calls();
  assert.equal(calls.length, 6, "create tables, load, two anchor reads, insert, anchor upsert");
  for (const call of calls) {
    assert.equal(call.password, "s3cret");
    assert.ok(!call.argv.join(" ").includes("s3cret"), "no password on the command line");
    assert.ok(call.argv.includes("postgres://omega@db.internal:5432/memory"));
  }
  assert.match(calls[0]!.stdin, /CREATE TABLE IF NOT EXISTS "agent_memory"\."events"/);
  assert.match(calls[1]!.stdin, /^SELECT payload_json::text AS payload_json FROM "agent_memory"\."events"/);
  assert.match(calls[0]!.stdin, /CREATE TABLE IF NOT EXISTS "agent_memory"\."events_anchor"/);
  assert.match(calls[2]!.stdin, /^SELECT anchor_json::text AS payload_json FROM "agent_memory"\."events_anchor"/);
  assert.match(calls[3]!.stdin, /^SELECT anchor_json::text AS payload_json FROM "agent_memory"\."events_anchor"/);
  assert.match(calls[4]!.stdin, /INSERT INTO "agent_memory"\."events" /);
  assert.match(calls[4]!.stdin, /Ada prefers email\./, "the event travels on stdin");
  assert.match(calls[5]!.stdin, /INSERT INTO "agent_memory"\."events_anchor"/);
  assert.match(calls[5]!.stdin, /omega-memory-event-anchor\/v1/, "the new chain head travels on stdin");
});

test("a missing connection string or an unsafe identifier is refused before psql runs", () => {
  assert.throws(() => createMemoryPostgresEventStore({}), { code: "MEV_INVALID_PERSISTENCE" });
  assert.throws(
    () => createMemoryPostgresEventStore({ connectionString: "postgres://db/memory", table: "events; drop" }),
    { code: "MEV_INVALID_PERSISTENCE", message: "table must be a safe PostgreSQL identifier." }
  );
});
