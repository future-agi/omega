// The scheduling-and-queues page, against a real PostgreSQL server: the work-queue example's flow
// (submit once, lease, fail, lease again, dead-letter) with its log in PostgreSQL instead of a file, and
// the queue reopened by a different process. It checks what the page promises: every change is a
// row in the server's event table, in order, and a queue opened anywhere on that table has the
// same state.
//
// Start a server (the host needs no psql: the store runs psql inside the container), then run it:
//
//   docker run -d --name omega-docs-postgres -m 1g -e POSTGRES_PASSWORD=omega -e POSTGRES_DB=omega postgres:16
//   OMEGA_DOCS_PG_CONTAINER=omega-docs-postgres \
//     node --import tsx --test examples/docs/orchestration/scheduling-and-queues/work-queue.docker.test.ts
//   docker rm -f -v omega-docs-postgres
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWorkQueue, createWorkQueuePostgresEventStore } from "@omega/core";

const CONTAINER = process.env.OMEGA_DOCS_PG_CONTAINER ?? "";
/** Resolved inside the container by the wrapped psql, so 127.0.0.1 is the server's own host. */
const CONNECTION = "postgresql://postgres:omega@127.0.0.1:5432/omega";

function serverSql(statement: string): string {
  return execFileSync("docker", ["exec", "-i", CONTAINER, "psql", "--no-psqlrc", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "omega", "-t", "-A", "-c", statement], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000
  }).trim();
}

function skipReason(): string | undefined {
  if (CONTAINER === "") return "set OMEGA_DOCS_PG_CONTAINER to a running postgres:16 container";
  try {
    return serverSql("SELECT 1") === "1" ? undefined : `container ${CONTAINER} did not answer SELECT 1`;
  } catch (error) {
    return `container ${CONTAINER} is not reachable: ${(error as Error).message.split("\n")[0]}`;
  }
}

const REOPEN = `
import { createWorkQueue, createWorkQueuePostgresEventStore } from "@omega/core";
const [connectionString, psqlCommand, table] = process.argv.slice(1);
const queue = createWorkQueue({ eventStore: createWorkQueuePostgresEventStore({ connectionString, psqlCommand, table }), now: () => 10_000 });
console.log(JSON.stringify({ size: queue.size(), dead: queue.listDead().map((item) => item.idempotencyKey) }));
`;

test("the work queue keeps its log in PostgreSQL, and another process reopens it", { skip: skipReason() }, () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-pg-"));
  // The store's default bridge runs psql; this one runs it inside the container.
  const psqlCommand = join(dir, "psql-in-container.sh");
  writeFileSync(psqlCommand, `#!/bin/sh\nexec docker exec -i ${CONTAINER} psql "$@"\n`, { mode: 0o755 });
  const table = `docs_queue_${randomBytes(3).toString("hex")}`;
  try {
    let now = 0;
    const eventStore = createWorkQueuePostgresEventStore({ connectionString: CONNECTION, psqlCommand, table });
    const queue = createWorkQueue({ eventStore, now: () => now });

    const job = { tenantId: "acme", idempotencyKey: "invoice-42", kind: "send_invoice", payload: { id: 42 } };
    const first = queue.enqueue({ ...job, maxAttempts: 1 });
    const repeat = queue.enqueue(job);
    const log: string[] = [];
    for (const retryInMs of [5_000, 5_000]) {
      const lease = queue.lease("worker-1");
      if (lease === undefined) break;
      const after = queue.fail(lease.leaseId, "mail server down", { retryInMs });
      log.push(`attempt ${after.attempts}: ${after.state}`);
      now += retryInMs;
    }
    queue.close?.();

    const rows = serverSql(`SELECT string_agg(event_type, ',' ORDER BY event_seq) FROM public.${table}`);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", REOPEN, CONNECTION, psqlCommand, table], {
      encoding: "utf8",
      cwd: import.meta.dirname
    });
    assert.equal(child.status, 0, child.stderr);
    const reopened = JSON.parse(child.stdout.trim()) as { size: number; dead: string[] };

    process.stdout.write(`server: ${serverSql("SELECT version()").split(" on ")[0]}\n`);
    process.stdout.write(`${log.join("\n")}\nrows in ${table}: ${rows}\n`);
    process.stdout.write(`another process reopened it: ${reopened.size} job(s), dead-lettered: ${reopened.dead.join(",")}\n`);
    assert.equal(first.deduped, false);
    assert.equal(repeat.deduped, true);
    // The same two attempts as the page's file-backed run: maxAttempts counts retries.
    assert.deepEqual(log, ["attempt 1: queued", "attempt 2: dead"]);
    // The deduped second enqueue writes no row.
    assert.equal(rows, "enqueued,leased,failed,leased,dead_lettered");
    assert.deepEqual(reopened, { size: 1, dead: ["invoice-42"] });
  } finally {
    try {
      serverSql(`DROP TABLE IF EXISTS public.${table}`);
    } catch {
      // Best effort: the table is named for this run only.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
