// retrievalMode "ann" with vectorDimensions adds `approx vector(3)` and an HNSW index, writes the
// approx column, and orders by `<=>` with LIMIT annLimit: the record outside the limit gets no
// semantic term. Without vectorDimensions, "ann" runs the exact query.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PgVectorMemoryStore } from "@omega/memory";
import { conceptEmbedder } from "../../concept-embedder.ts";
import { pgStandIn } from "../../pgvector-stand-in.ts";
import { main } from "./ann.ts";

test("ann mode builds and uses the HNSW index", async () => {
  const client = pgStandIn();
  const hits = await main(conceptEmbedder, client);
  const sql = client.statements.map((statement) => statement.sql).join("\n");
  assert.match(sql, /exact double precision\[\] NOT NULL, approx vector\(3\)/);
  assert.match(sql, /USING hnsw \(approx vector_cosine_ops\)/);
  assert.match(sql, /\(d->>'vector'\)::vector/);
  assert.match(sql, /ORDER BY approx <=> .*\s*LIMIT 1/);
  assert.equal(hits[0]?.record.content, "Invoices above 50,000 USD need a second signature.");
  const second = hits.find((hit) => hit.record.content.startsWith("Large invoices"));
  assert.doesNotMatch(second?.reason ?? "", /Semantic similarity/);
});

test("without vectorDimensions, ann mode sends the exact query", async () => {
  const client = pgStandIn();
  const store = await PgVectorMemoryStore.open({ client, embedder: conceptEmbedder, retrievalMode: "ann" });
  await store.put({ scope: "global", content: "Invoices need a signature.", tags: [], importance: 0.5 });
  await store.indexVectors();
  await store.search({ text: "sign the bills", scopes: ["global"] });
  assert.equal(store.describe().retrievalMode, "ann");
  assert.ok(client.statements.every((statement) => !statement.sql.includes("ORDER BY approx")));
});
