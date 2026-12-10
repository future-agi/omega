// The Supabase page's minimal example against Supabase's own Postgres distribution
// (`supabase/postgres`, the server supabase-local and hosted projects run), through the default
// `psql` transport. The page's output block is `supabase.output.txt`; both tests below must print
// exactly that file.
//
//   scripts/memory-live/run-sql-stores.sh supabase        # starts supabase/postgres:17.6.1.160, runs this, removes it
//
// Or against your own server: OMEGA_DOCS_SUPABASE_PSQL is the argv that starts psql (default `psql`),
// OMEGA_DOCS_SUPABASE_URL the connection string (default: supabase-local's `supabase start` port).
// The server must hold the `supabase_admin` role: a plain Postgres is the pgvector page's case.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { captureLog, freshPrefix, liveGate, pinnedOutput } from "./live-output.ts";
import { pgStandIn } from "./pgvector-stand-in.ts";
import { main } from "./supabase.ts";

const PSQL = (process.env.OMEGA_DOCS_SUPABASE_PSQL ?? "psql").split(/\s+/);
const URL = process.env.OMEGA_DOCS_SUPABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";

async function sql(statement: string): Promise<string> {
  const run = promisify(execFile);
  const args = [...PSQL.slice(1), URL, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", statement];
  const { stdout } = await run(PSQL[0]!, args, { timeout: 15_000 });
  return stdout.trim();
}

const isSupabase = await sql("SELECT count(*) FROM pg_roles WHERE rolname = 'supabase_admin'").then((out) => out === "1", () => false);

test("the stand-in run prints the page's output block", async (t) => {
  const lines = captureLog(t);
  await main({ client: pgStandIn() });
  assert.deepEqual(lines, pinnedOutput("supabase.output.txt"));
});

test(
  "the page's example against supabase/postgres prints the page's output block",
  { skip: liveGate(isSupabase, `no supabase/postgres answers at ${URL} through \`${PSQL.join(" ")}\`; run scripts/memory-live/run-sql-stores.sh supabase`) },
  async (t) => {
    assert.ok(isSupabase, `OMEGA_DOCS_REQUIRE_LIVE=1, but no server with the supabase_admin role answers at ${URL}`);
    const tablePrefix = freshPrefix("omega_docs_supabase");
    t.after(() => sql(`DROP TABLE IF EXISTS ${tablePrefix}_records, ${tablePrefix}_vectors`));
    const lines = captureLog(t);
    const psql = { command: PSQL[0]!, commandArgs: PSQL.slice(1) };
    const hits = await main({ supabase: { connectionString: URL }, psql, tablePrefix });

    assert.deepEqual(lines, pinnedOutput("supabase.output.txt"));
    const stored = await sql(`SELECT record::text FROM ${tablePrefix}_records WHERE id = '${hits[0]!.record.id}'`);
    assert.equal(stored, JSON.stringify(hits[0]!.record), "the record is stored as its exact JSON text");
    assert.equal(await sql(`SELECT count(*) FROM ${tablePrefix}_records`), "2");
  }
);
