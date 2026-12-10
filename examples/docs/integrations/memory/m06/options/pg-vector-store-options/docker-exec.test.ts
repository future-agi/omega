// commandArgs go before psql's own arguments. With a wrapper, the connection string (when there is
// one) is passed as given, password included, because the wrapper may not forward PGPASSWORD.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPsqlBridge } from "@omega/memory";
import { writeFakePsql } from "../../pgvector-stand-in.ts";
import { main } from "./docker-exec.ts";

test("commandArgs lead psql's arguments; a wrapped connection string keeps its password", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-psql-"));
  const log = join(dir, "calls.jsonl");
  process.env.FAKE_PSQL_LOG = log;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.FAKE_PSQL_LOG;
  });
  const fake = writeFakePsql(dir); // stands in for `docker`

  await main(fake);
  const calls = () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(calls()[0].argv, ["exec", "-i", "omega-pg", "psql", "-U", "postgres", "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1"]);

  const wrapped = createPsqlBridge({ command: fake, commandArgs: ["exec"], connectionString: "postgresql://u:pw@db/memory" });
  await wrapped.query("SELECT coalesce(json_agg(1), '[]'::json)");
  const last = calls().at(-1);
  assert.equal(last.argv.at(-1), "postgresql://u:pw@db/memory");
  assert.equal(last.password, null);
});
