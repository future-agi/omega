// The PostgreSQL work-queue event store against a REAL PostgreSQL server, through the default `psql`
// bridge. The unit tests use an in-memory stand-in for the client; this file proves the SQL itself:
// the schema setup, parameter rendering, JSONB payloads, ordering and the restart replay.
//
// Runs only when OMEGA_TEST_POSTGRES_URL names a server (CI's `postgres` job starts one in a service
// container); OMEGA_TEST_PSQL overrides the `psql` binary. Each run uses its own schema and drops it.

import { execFileSync } from "node:child_process";

import { afterAll, describe, expect, it } from "vitest";

import {
  WorkQueueError,
  createWorkQueue,
  createWorkQueuePostgresEventStore,
  type WorkQueueOptions
} from "./harness-os/process-queue/index.js";

const CONNECTION = process.env.OMEGA_TEST_POSTGRES_URL?.trim() ?? "";
const PSQL = process.env.OMEGA_TEST_PSQL?.trim() || "psql";
const SCHEMA = `omega_wq_it_${process.pid}_${Date.now().toString(36)}`;
const T0 = 1_000;

function mints(prefix = ""): Pick<WorkQueueOptions, "mintItemId" | "mintLeaseId"> {
  let itemN = 0;
  let leaseN = 0;
  return {
    mintItemId: () => `${prefix}item-${(itemN += 1)}`,
    mintLeaseId: () => `${prefix}lease-${(leaseN += 1)}`
  };
}

function psql(sql: string): string {
  return execFileSync(PSQL, ["--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--tuples-only", "--no-align", "--dbname", CONNECTION, "--command", sql], {
    encoding: "utf8"
  });
}

function store(table = "work_queue_events") {
  return createWorkQueuePostgresEventStore({ connectionString: CONNECTION, schema: SCHEMA, table, psqlCommand: PSQL });
}

describe.skipIf(CONNECTION.length === 0)("work-queue Postgres event store against a real server", () => {
  afterAll(() => {
    psql(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  });

  it("creates its table, persists every event, and a restarted queue replays the same state", () => {
    const first = createWorkQueue({ eventStore: store(), ...mints(), now: () => 0, leaseVisibilityMs: 60_000 });
    first.enqueue({ idempotencyKey: "pg-a", kind: "society-work", tenantId: "soc-a", payload: { note: "it's \"quoted\" — ünïcode" } }, { now: T0 });
    first.enqueue({ idempotencyKey: "pg-b", kind: "society-work", tenantId: "soc-b", payload: { workItemId: "pg-b" } }, { now: T0 + 1 });
    const done = first.lease("worker-a", { now: T0 + 2 })!;
    first.complete(done.leaseId, { now: T0 + 3 });
    const held = first.lease("worker-b", { now: T0 + 4 })!;
    const beforeRestart = first.list();
    first.close?.();

    expect(psql(`SELECT count(*) FROM "${SCHEMA}"."work_queue_events"`).trim()).toBe("5");
    expect(psql(`SELECT item_state FROM "${SCHEMA}"."work_queue_events" ORDER BY event_seq`).trim().split("\n")).toEqual([
      "queued", "queued", "leased", "done", "leased"
    ]);

    const second = createWorkQueue({ eventStore: store(), ...mints("r-"), now: () => 0, leaseVisibilityMs: 60_000 });
    expect(second.list()).toEqual(beforeRestart);
    expect(second.get(held.item.id)?.state).toBe("leased");
    expect(second.list().find((item) => item.idempotencyKey === "pg-a")?.payload).toEqual({ note: "it's \"quoted\" — ünïcode" });
    expect(second.enqueue({ idempotencyKey: "pg-a", kind: "society-work", tenantId: "soc-a", payload: {} }, { now: T0 + 5 }).deduped).toBe(true);
    second.complete(held.leaseId, { now: T0 + 6 });
    second.close?.();

    const third = createWorkQueue({ eventStore: store(), ...mints("rr-"), now: () => 0, leaseVisibilityMs: 60_000 });
    expect(third.get(held.item.id)?.state).toBe("done");
    expect(third.listEvents()).toHaveLength(6);
    third.close?.();
  });

  it("refuses a corrupt payload row on load instead of replaying it", () => {
    store("corrupt_events").close();
    psql(`INSERT INTO "${SCHEMA}"."corrupt_events" (event_seq, event_type, event_at, item_id, item_state, idempotency_key, kind, priority, payload_json)
      VALUES (1, 'enqueued', 0, 'x', 'queued', 'k', 'job', 'normal', '{"not":"an event"}'::jsonb)`);
    expect(() => createWorkQueue({ eventStore: store("corrupt_events"), ...mints() })).toThrowError(WorkQueueError);
  });
});
