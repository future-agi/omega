// The *.postgres test files (run-store-url*, thread-resources) share one database and agent-server's fixed run store schema (omega_studio), and
// drop that schema between tests. Run in parallel forks, one file's drop lands in the middle of another's start ("Workflow
// run store initialize failed"). Each such file holds one Postgres advisory lock for its whole run, so they run one at a
// time against each other; every other test file is untouched. Nothing here runs without OMEGA_TEST_POSTGRES_URL.
import { createRequire } from "node:module";
import { afterAll, beforeAll } from "vitest";

type Client = { connect(): Promise<void>; query(text: string, values?: unknown[]): Promise<unknown>; end(): Promise<void> };
const LOCK = 7_401_302_117; // one fixed key for these files only
const SERIAL = /\.postgres\.test\.ts$/;
const url = process.env.OMEGA_TEST_POSTGRES_URL;
let client: Client | undefined;

beforeAll(async (suite) => {
  const file = (suite as { filepath?: string; file?: { filepath?: string } }).file?.filepath ?? (suite as { filepath?: string }).filepath ?? "";
  if (!url || !SERIAL.test(file)) return;
  const { Client: PgClient } = createRequire(new URL("../studio/package.json", import.meta.url))("pg") as { Client: new (config: object) => Client };
  client = new PgClient({ connectionString: url });
  await client.connect();
  await client.query("SELECT pg_advisory_lock($1)", [LOCK]);
}, 900_000);

afterAll(async () => {
  const held = client;
  client = undefined;
  if (!held) return;
  try { await held.query("SELECT pg_advisory_unlock($1)", [LOCK]); } finally { await held.end(); }
});
