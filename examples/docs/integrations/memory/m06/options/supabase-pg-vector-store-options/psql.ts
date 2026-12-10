// The psql bridge for Supabase takes every knob except the connection string, which comes from
// `supabase`. Here: a longer per-statement budget for a far-away pooler.
import { openSupabasePgVectorStore } from "@omega/memory";

export async function main(command = "psql") {
  const password = process.env.SUPABASE_DB_PASSWORD ?? "";
  const store = await openSupabasePgVectorStore({
    supabase: { host: "127.0.0.1", port: 54322, password }, // (1)
    psql: { command, timeoutMs: 60_000 } // (2)
  });
  const records = await store.list();
  await store.close();
  return records;
}
