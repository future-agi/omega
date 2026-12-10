// `client` wins over `supabase`: a target that cannot be resolved is never looked at when a client
// is given, and every statement goes to the client.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openSupabasePgVectorStore } from "@omega/memory";
import { pgStandIn } from "../../pgvector-stand-in.ts";
import { main } from "./client.ts";

test("with a client, every statement goes to it and the target is not resolved", async (t) => {
  const saved = process.env.SUPABASE_DB_PASSWORD;
  delete process.env.SUPABASE_DB_PASSWORD;
  t.after(() => {
    if (saved !== undefined) process.env.SUPABASE_DB_PASSWORD = saved;
  });
  const pool = pgStandIn();
  assert.deepEqual(await main(pool), ["Support replies within four business hours."]);
  const kinds = pool.statements.map((statement) => statement.sql.trim().split(/\s+/)[0]);
  assert.equal(kinds[0], "CREATE");
  assert.ok(kinds.includes("INSERT"), "the write went through the client");
  // Without a client, the same target is refused: it has no password.
  await assert.rejects(main(), /pass `connectionString`, or `projectRef` \+ `password`/);
});

test("a client with an unresolvable target opens; the target alone is refused", async () => {
  const target = { projectRef: "x" };
  const store = await openSupabasePgVectorStore({ client: pgStandIn(), supabase: target });
  await store.close();
  await assert.rejects(openSupabasePgVectorStore({ supabase: target }), /`projectRef` \+ `password`/);
});
