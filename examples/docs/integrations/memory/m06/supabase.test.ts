// The Supabase example with the stand-in database client: openSupabasePgVectorStore opens the
// unmodified pgvector store, so the schema, the writes and the reads are PgVectorMemoryStore's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openSupabasePgVectorStore, PgVectorMemoryStore } from "@omega/memory";
import { pgStandIn } from "./pgvector-stand-in.ts";
import { main } from "./supabase.ts";

test("the example writes two records and recalls the report preference", async (t) => {
  t.mock.method(console, "log", () => {});
  const client = pgStandIn();
  const hits = await main({ client });
  assert.equal(hits[0]?.record.content, "Lee wants weekly usage reports on Mondays.");
  assert.match(client.statements[0]!.sql, /CREATE TABLE IF NOT EXISTS omega_memory_records/);
});

test("the store it returns is a PgVectorMemoryStore; a missing target is refused", async () => {
  const store = await openSupabasePgVectorStore({ client: pgStandIn() });
  assert.ok(store instanceof PgVectorMemoryStore);
  await assert.rejects(openSupabasePgVectorStore({}), /pass `supabase` \(a connection target\) or `client`/);
});
