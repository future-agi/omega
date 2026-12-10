// The ways to say where a Supabase database is. resolveSupabaseConnectionString is the
// function openSupabasePgVectorStore applies to `supabase`; it builds the URL psql dials.
import { resolveSupabaseConnectionString as resolve } from "@omega/memory";

export async function main(password = process.env.SUPABASE_DB_PASSWORD ?? "") {
  const projectRef = "abcdefghijklmnopqrst";
  const poolerHost = "aws-0-us-east-1.pooler.supabase.com";
  const dashboardUrl = `postgresql://postgres@db.${projectRef}.supabase.co/postgres`;
  return {
    pooler: resolve({ projectRef, password, poolerHost }), // (1)
    transaction: resolve({ projectRef, password, poolerHost, poolerPort: 6543 }), // (2)
    direct: resolve({ projectRef, password }), // (3)
    local: resolve({ host: "127.0.0.1", port: 54322, password }), // (4)
    selfHosted: resolve({
      host: "db.internal",
      password,
      database: "memory", // (5)
      user: "omega",
      sslmode: "verify-full"
    }),
    pasted: resolve({ connectionString: dashboardUrl }) // (6)
  };
}
