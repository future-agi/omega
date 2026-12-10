// The pgvector page's minimal example against a REAL PostgreSQL + pgvector server, through the
// default `psql` transport. The page's output block is `pgvector.output.txt`; both tests below
// must print exactly that file, so the block cannot drift from what a reader sees. A third test runs
// the page's ANN-mode example (`options/pg-vector-store-options/ann.ts`) against the same server.
//
//   scripts/memory-live/run-sql-stores.sh pgvector        # starts pgvector/pgvector:pg16, runs this, removes it
//
// Or against your own server: OMEGA_DOCS_PGVECTOR_PSQL is the argv that starts psql (default `psql`;
// e.g. `docker exec -i my-pg psql`), OMEGA_DOCS_PGVECTOR_URL the libpq URL that psql dials. With
// neither server nor OMEGA_DOCS_REQUIRE_LIVE=1, the live test skips and names what to start.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { createPsqlBridge } from "@omega/memory";
import { conceptEmbedder } from "./concept-embedder.ts";
import { captureLog, freshPrefix, liveGate, pinnedOutput } from "./live-output.ts";
import { main as annMain } from "./options/pg-vector-store-options/ann.ts";
import { main } from "./pgvector.ts";
import { pgStandIn } from "./pgvector-stand-in.ts";

const PSQL = (process.env.OMEGA_DOCS_PGVECTOR_PSQL ?? "psql").split(/\s+/);
const URL = process.env.OMEGA_DOCS_PGVECTOR_URL ?? "postgresql://postgres:omega@127.0.0.1:55433/omega_memory";

async function sql(statement: string, url = URL): Promise<string> {
  const run = promisify(execFile);
  const args = [...PSQL.slice(1), url, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", statement];
  const { stdout } = await run(PSQL[0]!, args, { timeout: 15_000 });
  return stdout.trim();
}

const reachable = await sql("SELECT 1").then((out) => out === "1", () => false);

test("the stand-in run prints the page's output block", async (t) => {
  const lines = captureLog(t);
  await main({ client: pgStandIn() });
  assert.deepEqual(lines, pinnedOutput("pgvector.output.txt"));
});

test(
  "the page's example against a real server prints the page's output block",
  { skip: liveGate(reachable, `no PostgreSQL answers at ${URL} through \`${PSQL.join(" ")}\`; run scripts/memory-live/run-sql-stores.sh pgvector`) },
  async (t) => {
    assert.ok(reachable, `OMEGA_DOCS_REQUIRE_LIVE=1, but no PostgreSQL answers at ${URL}`);
    const tablePrefix = freshPrefix("omega_docs_pgvector");
    t.after(() => sql(`DROP TABLE IF EXISTS ${tablePrefix}_records, ${tablePrefix}_vectors`));
    const lines = captureLog(t);
    const hits = await main({ psql: { command: PSQL[0]!, commandArgs: PSQL.slice(1), connectionString: URL }, tablePrefix });

    assert.deepEqual(lines, pinnedOutput("pgvector.output.txt"));
    assert.equal(await sql("SELECT extversion IS NOT NULL FROM pg_extension WHERE extname = 'vector'"), "t");
    const stored = await sql(`SELECT record::text FROM ${tablePrefix}_records WHERE id = '${hits[0]!.record.id}'`);
    assert.equal(stored, JSON.stringify(hits[0]!.record), "the record is stored as its exact JSON text");
    assert.equal(await sql(`SELECT count(*) FROM ${tablePrefix}_records`), "2");
  }
);

test(
  "the page's ANN-mode example builds the HNSW index on a real server and honours annLimit",
  { skip: liveGate(reachable, `no PostgreSQL answers at ${URL} through \`${PSQL.join(" ")}\`; run scripts/memory-live/run-sql-stores.sh pgvector`) },
  async (t) => {
    assert.ok(reachable, `OMEGA_DOCS_REQUIRE_LIVE=1, but no PostgreSQL answers at ${URL}`);
    // ann.ts uses the default table names, so it gets a database of its own.
    const database = freshPrefix("omega_docs_ann");
    const url = URL.replace(/\/[^/?]*(\?|$)/, `/${database}$1`);
    await sql(`CREATE DATABASE ${database}`);
    t.after(() => sql(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`));
    const client = createPsqlBridge({ command: PSQL[0]!, commandArgs: PSQL.slice(1), connectionString: url });
    const hits = await annMain(conceptEmbedder, client);

    const index = await sql("SELECT indexdef FROM pg_indexes WHERE indexname = 'omega_memory_vectors_hnsw'", url);
    assert.match(index, /USING hnsw \(approx vector_cosine_ops\)/);
    assert.equal(await sql("SELECT count(*) FROM omega_memory_vectors WHERE approx IS NOT NULL", url), "2");
    assert.equal(hits[0]?.record.content, "Invoices above 50,000 USD need a second signature.");
    assert.match(hits[0]?.reason ?? "", /Semantic similarity/);
    const semantic = hits.filter((hit) => /Semantic similarity/.test(hit.reason ?? ""));
    assert.equal(semantic.length, 1, "annLimit 1: only the nearest record gets a semantic term");
  }
);
