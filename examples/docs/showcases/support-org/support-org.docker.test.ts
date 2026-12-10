// The support-org showcase on a REAL PostgreSQL with pgvector, not the stand-in client: the two
// days run on the scripted model (no key), and every memory read and write goes through `psql` to a
// server in Docker. It checks that the org prints the same 29 lines as on the in-process store, and
// reads the rows back from the server with SQL of its own. A second test gives the org's memory an
// embedder, so the vector path runs too: vectors written to a pgvector column and an HNSW index, and
// a search that pgvector's own nearest-neighbour operator answers.
//
// Skipped, visibly, when no server answers. To run it:
//   docker run -d --name omega-pgvector -e POSTGRES_PASSWORD=omega -e POSTGRES_DB=support \
//     -p 55491:5432 pgvector/pgvector:pg16
//   OMEGA_TEST_PGVECTOR_PSQL="docker exec -i omega-pgvector psql -U postgres -d support" \
//     node --import tsx --import ./examples/docs/_shared/preload.ts --test \
//     examples/docs/showcases/support-org/support-org.docker.test.ts
// OMEGA_TEST_PGVECTOR_PSQL is the psql command as space-separated words; with a local psql, use
// `psql postgresql://postgres:omega@127.0.0.1:55491/support`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test, type TestContext } from "node:test";
import { InMemoryMemoryStore, PgVectorMemoryStore, type MemoryEmbedder } from "@omega/core";
import { loadHandbook, PRODUCTION, WORKSPACE } from "./memory.ts";
import { main as scenario } from "./scenario.ts";
import { keyless } from "./show.ts";

delete process.env.OMEGA_LIVE_MODEL; // the scripted model plays every agent

const PSQL = (process.env.OMEGA_TEST_PGVECTOR_PSQL ?? "docker exec -i omega-pgvector psql -U postgres -d support")
  .trim()
  .split(/\s+/);

function sql(statement: string): string {
  return execFileSync(PSQL[0]!, [...PSQL.slice(1), "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", statement], {
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function reachable(): boolean {
  try {
    return sql("SELECT 1;") === "1";
  } catch {
    return false;
  }
}

const live = reachable();
const skip = live ? false : `no PostgreSQL answers through: ${PSQL.join(" ")}`;
const printed = (t: TestContext) => t.mock.method(console, "log", () => {});
const lines = (log: ReturnType<typeof printed>) => log.mock.calls.map((call) => call.arguments.join(" "));

test("the two days on a real PostgreSQL + pgvector print what the in-process store prints", { skip }, async (t) => {
  const tablePrefix = `support_memory_${process.pid}`; // a prefix of its own, so a rerun starts empty
  sql(`DROP TABLE IF EXISTS ${tablePrefix}_records, ${tablePrefix}_vectors CASCADE;`);
  t.after(() => sql(`DROP TABLE IF EXISTS ${tablePrefix}_records, ${tablePrefix}_vectors CASCADE;`));
  const openMemory = () =>
    PgVectorMemoryStore.open({
      ...PRODUCTION,
      tablePrefix,
      psql: { command: PSQL[0]!, commandArgs: PSQL.slice(1), timeoutMs: 60_000 }
    });

  const log = printed(t);
  const { result } = await keyless(scenario, openMemory);
  const onPostgres = lines(log);
  log.mock.resetCalls();
  const inProcess = new InMemoryMemoryStore();
  await keyless(scenario, async () => inProcess);
  const onInProcess = lines(log);
  log.mock.restore();

  assert.deepEqual(result.refundsPaid, ["A-1042 42", "A-1043 120"]);
  assert.equal(onPostgres.length, 29);
  assert.deepEqual(onPostgres, onInProcess, "the store decides where memory lives, not what the org does");

  // Read the server's own tables: the handbook loaded once, four case notes, user notes are Ada's.
  const count = (where: string) => Number(sql(`SELECT count(*) FROM ${tablePrefix}_records WHERE ${where};`));
  assert.equal(count("record::text LIKE '%\"handbook\"%'"), 3);
  assert.equal(count("record::text LIKE '%\"case-note\"%'"), 4);
  assert.equal(count("record->>'scope' = 'user' AND record->>'ownerId' <> 'ada'"), 0);
  assert.equal(count("true"), 7);
  assert.equal(sql("SELECT extname FROM pg_extension WHERE extname = 'vector';"), "vector");
  // Exact mode: no embedder, so no vector is written or searched. The vector path is not exercised here.
  assert.equal(Number(sql(`SELECT count(*) FROM ${tablePrefix}_vectors;`)), 0);
  console.log(`pgvector rows: ${count("true")} records in ${tablePrefix}_records`);
});

/**
 * A deterministic stand-in for an embedding model: one dimension per concept, counting the concept's
 * words in the text, and a small constant so no vector is all zeros. "money back" and "refunded" land
 * on the same dimension, which word matching alone would not see.
 */
const CONCEPTS = [
  ["refund", "money back", "reimburse"],
  ["duplicate", "double", "twice"],
  ["parcel", "lost", "transit", "shipping", "sent again"],
  ["manager", "approval"]
];
const conceptEmbedder: MemoryEmbedder = {
  id: "support-concepts-v1",
  embed: (text) => [...CONCEPTS.map((words) => words.filter((word) => text.toLowerCase().includes(word)).length), 0.1]
};

test("with an embedder, memory writes vectors to pgvector and the HNSW index answers a search by meaning", { skip }, async (t) => {
  const tablePrefix = `support_vectors_${process.pid}`;
  sql(`DROP TABLE IF EXISTS ${tablePrefix}_records, ${tablePrefix}_vectors CASCADE;`);
  t.after(() => sql(`DROP TABLE IF EXISTS ${tablePrefix}_records, ${tablePrefix}_vectors CASCADE;`));
  const memory = await PgVectorMemoryStore.open({
    ...PRODUCTION,
    tablePrefix,
    psql: { command: PSQL[0]!, commandArgs: PSQL.slice(1), timeoutMs: 60_000 },
    embedder: conceptEmbedder,
    vectorDimensions: CONCEPTS.length + 1,
    retrievalMode: "ann"
  });
  assert.equal(memory.describe().retrievalMode, "ann");
  await loadHandbook(memory);
  const question = "I was charged twice. Can I get my money back?";
  const ask = () => memory.search({ text: question, scopes: ["workspace"], workspaceId: WORKSPACE, limit: 3 });
  assert.deepEqual(await ask(), [], "no rule shares a word with the question, and no vector is stored yet");

  assert.equal(await memory.indexVectors(), 3, "one vector per handbook rule, written in one batch");
  assert.equal(await memory.indexVectors(), 0, "the vectors are stored: nothing is embedded twice");
  const [best] = await ask();
  assert.equal(best?.record.content, "Refund policy: a duplicate charge is refunded at once.");
  assert.equal(best?.signals?.mode, "embedding");

  // The server's own tables: one vector per handbook rule, under this embedder's id, in a vector(5)
  // column with an HNSW index, and pgvector's cosine operator ranks the same rule first.
  assert.equal(Number(sql(`SELECT count(*) FROM ${tablePrefix}_vectors WHERE embedder_id = 'support-concepts-v1';`)), 3);
  assert.equal(sql(`SELECT DISTINCT vector_dims(approx) FROM ${tablePrefix}_vectors;`), "5");
  assert.equal(sql(`SELECT indexdef LIKE '%USING hnsw (approx vector_cosine_ops)%' FROM pg_indexes WHERE indexname = '${tablePrefix}_vectors_hnsw';`), "t");
  const query = JSON.stringify(await conceptEmbedder.embed(question));
  const nearest = sql(
    `SELECT r.record->>'content' FROM ${tablePrefix}_vectors v JOIN ${tablePrefix}_records r ON r.id = v.id ` +
      `ORDER BY v.approx <=> '${query}'::vector LIMIT 1;`
  );
  assert.equal(nearest, "Refund policy: a duplicate charge is refunded at once.");
  console.log(`pgvector vectors: 3 rows of vector(5), nearest to "${question}": ${nearest}`);
});
