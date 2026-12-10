// The psql bridge, driven through a stand-in `psql` executable that records what it was given: the
// password moves from the connection string to PGPASSWORD, the statement goes in on stdin with
// ON_ERROR_STOP, and timeoutMs kills a statement that runs too long.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPsqlBridge } from "@omega/memory";
import { writeFakePsql } from "../../pgvector-stand-in.ts";
import { main } from "./psql.ts";

function setup(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-psql-"));
  const log = join(dir, "calls.jsonl");
  process.env.FAKE_PSQL_LOG = log;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.FAKE_PSQL_LOG;
    delete process.env.FAKE_PSQL_SLEEP;
    delete process.env.DATABASE_URL;
  });
  const calls = () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return { psql: writeFakePsql(dir), calls };
}

test("the password travels as PGPASSWORD, never in argv; statements go in on stdin", async (t) => {
  const { psql, calls } = setup(t);
  process.env.DATABASE_URL = "postgresql://omega:test-only-password@127.0.0.1:5432/memory";
  assert.deepEqual(await main(psql), []);

  const [schema, list] = calls();
  assert.deepEqual(schema.argv, ["-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "postgresql://omega@127.0.0.1:5432/memory"]);
  assert.equal(schema.password, "test-only-password");
  assert.match(schema.sql, /CREATE EXTENSION IF NOT EXISTS vector/);
  assert.match(list.sql, /json_agg\(record ORDER BY seq\)/);
  assert.ok(calls().every((call) => !call.argv.join(" ").includes("test-only-password")));
});

test("timeoutMs kills a statement that runs longer", async (t) => {
  const { psql } = setup(t);
  process.env.FAKE_PSQL_SLEEP = "1";
  const bridge = createPsqlBridge({ command: psql, timeoutMs: 200 });
  await assert.rejects(bridge.query("SELECT coalesce(json_agg(1), '[]'::json)"), /psql timed out after 200ms/);
});
