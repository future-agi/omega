import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { createMemoryEventLog } from "./event-log.js";
import { createMemoryPostgresEventStore, splitPostgresConnectionPassword } from "./postgres-store.js";
import { createMemoryScopeRef } from "../contracts.js";

/**
 * THE POSTGRES EVENT STORE AGAINST A REAL SERVER, through the default `psql` bridge (no injected
 * client). Reachability-gated like the backend docker tests: skipped visibly when no server answers.
 * CI runs it in the `memory-postgres` job with a `postgres` service and
 * OMEGA_TEST_EVENTLOG_PG_REQUIRED=1, which turns an unreachable server into a failure.
 *
 *   docker run -d --name omega-eventlog-pg -e POSTGRES_PASSWORD=omega -e POSTGRES_DB=omega_memory \
 *     -p 55434:5432 postgres:16
 *   OMEGA_TEST_EVENTLOG_PG_URL=postgresql://postgres:omega@127.0.0.1:55434/omega_memory \
 *     pnpm --filter @omega/memory exec vitest run src/event-log/postgres-store.docker.test.ts
 *
 * OMEGA_TEST_EVENTLOG_PG_PSQL overrides the `psql` program (default `psql` on PATH).
 */

const URL = process.env.OMEGA_TEST_EVENTLOG_PG_URL;
const PSQL = process.env.OMEGA_TEST_EVENTLOG_PG_PSQL ?? "psql";
const REQUIRED = process.env.OMEGA_TEST_EVENTLOG_PG_REQUIRED === "1";

function sql(statement: string): string {
  const { connection, password } = splitPostgresConnectionPassword(URL ?? "");
  return execFileSync(PSQL, ["--no-psqlrc", "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "--dbname", connection], {
    input: statement,
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, ...(password !== undefined ? { PGPASSWORD: password } : {}) }
  }).trim();
}

function reachable(): boolean {
  if (URL === undefined) return false;
  try {
    return sql("SELECT 1;") === "1";
  } catch {
    return false;
  }
}
const live = reachable();

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const producer = { id: "desk", source: "user" } as const;

describe("Postgres event store availability", () => {
  it.runIf(REQUIRED)("reaches the server CI provides", () => {
    expect(live, `no Postgres answered at OMEGA_TEST_EVENTLOG_PG_URL with ${PSQL}`).toBe(true);
  });
});

// Each store call spawns psql, so a test makes dozens of round trips: on a slow runner (or a psql
// reached through `docker exec`) that is several seconds, past vitest's 5 s default.
describe.skipIf(!live)("MemoryPostgresEventStore (real server, default psql bridge)", { timeout: 60_000 }, () => {
  const table = () => `omega_mev_${randomBytes(4).toString("hex")}`;

  it("appends, reloads in order and verifies the chain", () => {
    const options = { connectionString: URL!, table: table(), psqlCommand: PSQL };
    const log = createMemoryEventLog({ eventStore: createMemoryPostgresEventStore(options) });
    for (const text of ["one", "two", "three"]) log.append({ kind: "observe", scope, producer, content: { text } });
    const appended = log.list();
    log.close();

    const reopened = createMemoryEventLog({ eventStore: createMemoryPostgresEventStore(options) });
    expect(reopened.list()).toEqual(appended);
    expect(reopened.verifyChain()).toEqual({ ok: true, checkedEvents: 3 });
    expect(reopened.loadReport()?.quarantined).toEqual([]);
    reopened.close();
  });

  it("keeps a row edited outside the store loadable but breaks verifyChain", () => {
    const options = { connectionString: URL!, table: table(), psqlCommand: PSQL };
    const log = createMemoryEventLog({ eventStore: createMemoryPostgresEventStore(options) });
    log.append({ kind: "observe", scope, producer, content: { text: "one" } });
    log.append({ kind: "observe", scope, producer, content: { text: "two" } });
    log.close();
    sql(`UPDATE ${options.table} SET payload_json = jsonb_set(payload_json, '{content,text}', '"uno"') WHERE event_seq = 1;`);

    const reopened = createMemoryEventLog({ eventStore: createMemoryPostgresEventStore(options) });
    expect(reopened.list()).toHaveLength(2);
    expect(reopened.verifyChain().ok).toBe(false);
    reopened.close();
  });

  it("fails closed under strictLoad on a row that does not parse", () => {
    const options = { connectionString: URL!, table: table(), psqlCommand: PSQL };
    const log = createMemoryEventLog({ eventStore: createMemoryPostgresEventStore(options) });
    log.append({ kind: "observe", scope, producer, content: { text: "one" } });
    log.close();
    sql(`UPDATE ${options.table} SET payload_json = '{"not":"an event"}'::jsonb;`);

    expect(() => createMemoryEventLog({ eventStore: createMemoryPostgresEventStore(options), strictLoad: true }))
      .toThrow(/strictLoad|quarantined/);
  });
});
