// The pgvector example against an in-process stand-in for the database: the real driver runs, and
// the stand-in answers its SQL. The schema is created on open, a record is written as one `json`
// value (never `jsonb`, which reorders keys), and a second store reads the same rows back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PgVectorMemoryStore } from "@omega/memory";
import { conceptEmbedder } from "./concept-embedder.ts";
import { main } from "./pgvector.ts";
import { pgStandIn } from "./pgvector-stand-in.ts";

test("open creates the schema; put writes the record as json; search recalls it", async (t) => {
  t.mock.method(console, "log", () => {});
  const client = pgStandIn();
  const hits = await main({ client });

  assert.equal(hits[0]?.record.content, "Enterprise quotes need a signed NDA first.");
  const ddl = client.statements[0]!.sql;
  assert.match(ddl, /CREATE EXTENSION IF NOT EXISTS vector/);
  assert.match(ddl, /CREATE TABLE IF NOT EXISTS omega_memory_records \(\s*seq bigserial,\s*id text PRIMARY KEY,\s*scope text NOT NULL,\s*record json NOT NULL/);
  assert.match(ddl, /exact double precision\[\] NOT NULL\s*\)/, "no approx column without vectorDimensions");
  const insert = client.statements.find((statement) => statement.sql.includes("(id, scope, record)"))!;
  assert.match(insert.sql, /\(:payload\)::json/);
  assert.match(ddl, /CREATE INDEX IF NOT EXISTS omega_memory_records_scope ON omega_memory_records \(scope\)/);
  assert.equal(client.statements.filter((statement) => statement.sql.includes("USING hnsw")).length, 0);
});

test("stored vectors survive a restart: the second store embeds only the query", async () => {
  const client = pgStandIn();
  const first = await PgVectorMemoryStore.open({ client, embedder: conceptEmbedder });
  await first.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
  assert.equal(await first.indexVectors(), 1);
  const second = await PgVectorMemoryStore.open({ client, embedder: conceptEmbedder });
  assert.equal(await second.indexVectors(), 0, "the vector is already stored for concept-v1");
  const hits = await second.search({ text: "who must sign the big bills", scopes: ["global"] });
  assert.equal(hits[0]?.score.toFixed(2), "121.10");
});

test("a vector from another embedder is treated as missing and never served", async () => {
  const client = pgStandIn();
  const other = { id: "other-v2", embed: () => [1, 1, 1] };
  const first = await PgVectorMemoryStore.open({ client, embedder: other });
  await first.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
  await first.indexVectors();
  const second = await PgVectorMemoryStore.open({ client, embedder: conceptEmbedder });
  const before = await second.search({ text: "who must sign the big bills", scopes: ["global"] });
  assert.equal(before.length, 0, "the other embedder's vector is not used");
  assert.equal(await second.indexVectors(), 1, "re-embedded in the new space");
});
