// The Postgres event store on a real server: the page's psql.ts appends an event through the default
// `psql` bridge to postgres:16 in a Docker container, a second log replays it from the table, and
// psql itself counts the row. Your host needs no psql: `psqlCommand` names a two-line wrapper that
// runs the container's psql, the way you would point it at a psql that is not on PATH.
//
//   OMEGA_DOCS_DOCKER=1 node --import tsx --test examples/docs/memory/event-log/options/memory-postgres-event-store-options/psql.docker.test.ts
//
// The container is named <prefix>-postgres-<pid>, where the prefix is OMEGA_DOCS_DOCKER_PREFIX
// (default omega-docs), and is removed at the end.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createMemoryEventLog, createMemoryPostgresEventStore } from "@omega/memory";
import { main } from "./psql.ts";

const wanted = process.env.OMEGA_DOCS_DOCKER === "1";
const dockerUp = wanted && spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const skip = !wanted ? "set OMEGA_DOCS_DOCKER=1 to start Postgres in Docker" : !dockerUp ? "no Docker daemon" : undefined;
const name = `${process.env.OMEGA_DOCS_DOCKER_PREFIX ?? "omega-docs"}-postgres-${process.pid}`;
const dir = mkdtempSync(join(tmpdir(), "omega-pg-events-"));
const CONNECTION = "postgresql://postgres:omega-docs@127.0.0.1:5432/postgres";

function docker(args: readonly string[], input?: string) {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout: 120_000, ...(input !== undefined ? { input } : {}) });
  return { code: result.status, out: (result.stdout ?? "").trim(), err: result.stderr ?? "" };
}

after(() => {
  if (skip === undefined) docker(["rm", "-f", "-v", name]); // -v: the image declares a volume, and a forced remove keeps it
  rmSync(dir, { recursive: true, force: true });
});

test("the psql bridge writes to a real Postgres, and a new log replays the event", { skip }, async () => {
  const run = docker(["run", "-d", "--rm", "--name", name, "-m", "512m", "-e", "POSTGRES_PASSWORD=omega-docs", "postgres:16"]);
  assert.equal(run.code, 0, run.err);
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (docker(["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]).code === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  // The wrapper: the arguments and stdin the store sends to psql, and PGPASSWORD, passed to the container's psql.
  const psql = join(dir, "psql");
  writeFileSync(psql, `#!/bin/sh\nexec docker exec -i -e PGPASSWORD="$PGPASSWORD" ${name} psql "$@"\n`);
  chmodSync(psql, 0o755);

  const appended = await main(CONNECTION, psql);
  const reopened = createMemoryEventLog({ eventStore: createMemoryPostgresEventStore({ connectionString: CONNECTION, psqlCommand: psql, schema: "agent_memory", table: "events" }) });
  const replayed = reopened.list().map((event) => (event.content as { text?: string }).text);
  reopened.close?.();
  const rows = docker(["exec", "-i", name, "psql", "-U", "postgres", "-tAc", "select count(*) from agent_memory.events"]);

  process.stdout.write(`main() returned ${appended}\nreplayed by a new log: ${JSON.stringify(replayed)}\nselect count(*) from agent_memory.events -> ${rows.out}\n`);
  assert.equal(appended, 1);
  assert.deepEqual(replayed, ["Ada prefers email."]);
  assert.equal(rows.out, "1");
});
