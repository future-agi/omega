// With a Supabase target, psql dials the resolved URL and receives the password as PGPASSWORD;
// the other psql knobs apply as on the pgvector store.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeFakePsql } from "../../pgvector-stand-in.ts";
import { main } from "./psql.ts";

test("the resolved URL goes to psql, the password to PGPASSWORD", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-psql-"));
  const log = join(dir, "calls.jsonl");
  process.env.FAKE_PSQL_LOG = log;
  process.env.SUPABASE_DB_PASSWORD = "test-only-password";
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.FAKE_PSQL_LOG;
    delete process.env.SUPABASE_DB_PASSWORD;
  });
  assert.deepEqual(await main(writeFakePsql(dir)), []);
  const [first] = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(first.argv.at(-1), "postgresql://postgres@127.0.0.1:54322/postgres?options=-c%20extra_float_digits%3D3");
  assert.equal(first.password, "test-only-password");
});
