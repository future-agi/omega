// The PostgreSQL work-queue event store against a REAL PostgreSQL server, through the default `psql`
// bridge. The unit tests use an in-memory stand-in for the client; this file proves the SQL itself:
// the schema setup, parameter rendering, JSONB payloads, ordering and the restart replay.
//
// Runs only when OMEGA_TEST_POSTGRES_URL names a server (CI's `postgres` job starts one in a service
// container); OMEGA_TEST_PSQL overrides the `psql` binary. Each run uses its own schema and drops it.

import { execFileSync } from "node:child_process";
import { monitorEventLoopDelay } from "node:perf_hooks";

import { afterAll, describe, expect, it } from "vitest";

import {
  WorkQueueError,
  WorkQueueStatementTimeoutError,
  createWorkQueue,
  createWorkQueuePostgresEventStore,
  type WorkQueueOptions
} from "./harness-os/process-queue/index.js";
import { createTenantLeasePostgresStore, TenantLeaseError } from "./harness-os/tenant-lease/index.js";
import { PostgresStatementTimeoutError, runPostgresStatementAsync, runPsqlStatement } from "./harness-os/runtime/psql-bridge.js";
import { startSocietyLeaseRenewal } from "./society-lease-renewal.js";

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

  it("handles concurrent catch-up + insert in one appendIfCurrent round-trip against Postgres", async () => {
    const storeA = store("one_trip");
    const storeB = store("one_trip");
    const qA = createWorkQueue({ eventStore: storeA, ...mints("a-"), now: () => 0 });
    const qB = createWorkQueue({ eventStore: storeB, ...mints("b-"), now: () => 0 });

    const r1 = await qA.enqueueAsync!({ idempotencyKey: "k-1", kind: "work", payload: { n: 1 } }, { now: T0 });
    expect(r1.deduped).toBe(false);

    // qB is at seq 0 locally; qB's single appendIfCurrent CTE catches k-1 in 1 round-trip and deduplicates without throwing.
    const r2 = await qB.enqueueAsync!({ idempotencyKey: "k-1", kind: "work", payload: { n: 2 } }, { now: T0 + 1 });
    expect(r2.deduped).toBe(true);
    expect(r2.item.id).toBe(r1.item.id);
    qA.close?.();
    qB.close?.();
  });

  it("enforces configurable statement timeout against live Postgres with typed timeout errors", async () => {
    expect(() =>
      runPsqlStatement({
        command: PSQL,
        connectionString: CONNECTION,
        statement: "SELECT pg_sleep(0.25)",
        timeoutMs: 40
      })
    ).toThrow(PostgresStatementTimeoutError);

    await expect(
      runPostgresStatementAsync({
        command: PSQL,
        connectionString: CONNECTION,
        statement: "SELECT pg_sleep(0.25)",
        timeoutMs: 40
      })
    ).rejects.toMatchObject({ code: "statement_timeout", timeoutMs: 40 });

    expect(() =>
      createWorkQueuePostgresEventStore({ connectionString: CONNECTION, schema: SCHEMA, table: "bad_to", statementTimeoutMs: 0 })
    ).toThrow(WorkQueueError);
    expect(() =>
      createTenantLeasePostgresStore({ connectionString: CONNECTION, schema: SCHEMA, tablePrefix: "bad_to", statementTimeoutMs: -5 })
    ).toThrow(TenantLeaseError);
    // Ensure exported timeout error type is constructible for callers.
    expect(new WorkQueueStatementTimeoutError(50).code).toBe("statement_timeout");
  });

  it("supports additive async tenant-lease renewAsync and non-blocking society lease renewal", async () => {
    const leaseStore = createTenantLeasePostgresStore({
      connectionString: CONNECTION,
      schema: SCHEMA,
      tablePrefix: "soc_lease",
      psqlCommand: PSQL
    });
    const held = leaseStore.acquire({ tenantId: "tenant-pg", ownerId: "worker-pg", nowMs: 1_000, ttlMs: 30_000 })!;
    const renewed = await leaseStore.renewAsync!({ tenantId: "tenant-pg", ownerId: "worker-pg", token: held.token, nowMs: 2_000, ttlMs: 30_000 });
    expect(renewed?.expiresAtMs).toBe(32_000);
    leaseStore.close();

    const wqStore = store("society_renewal_events");
    const q = createWorkQueue({ eventStore: wqStore, ...mints("sr-"), now: () => 5_000, leaseVisibilityMs: 30_000 });
    await q.enqueueAsync!({ idempotencyKey: "job-1", kind: "society", payload: {} });
    const leased = (await q.leaseAsync!("w1"))!;
    const renewedItem = await q.renewLeaseAsync!(leased.leaseId, { now: 10_000 });
    expect(renewedItem.leaseExpiresAt).toBe(40_000);
    const onLost = () => {};
    const renewal = startSocietyLeaseRenewal(q, leased.leaseId, onLost);
    renewal.stop();
    q.close?.();
  });

  it("achieves >= 300 ops/s and <= 10ms max event-loop block on live Postgres 16", async () => {
    const qStore = store("pg16_bench_events");
    const leaseStore = createTenantLeasePostgresStore({
      connectionString: CONNECTION,
      schema: SCHEMA,
      tablePrefix: "pg16_bench_lease",
      psqlCommand: PSQL
    });
    const q = createWorkQueue({ eventStore: qStore, leaseVisibilityMs: 60_000 });
    try {
      await q.enqueueAsync!({ idempotencyKey: "warm-pg16", kind: "bench", payload: {} });
      const w = (await q.leaseAsync!("w0"))!;
      await q.completeAsync!(w.leaseId);

      const loopDelay = monitorEventLoopDelay({ resolution: 1 });
      loopDelay.enable();
      const started = performance.now();
      const itemCount = 120; // 360 queue ops (enqueue+lease+complete)
      for (let i = 0; i < itemCount; i += 1) {
        await q.enqueueAsync!({ idempotencyKey: `b-${i}`, kind: "bench", tenantId: `t-${i % 4}`, payload: { i } });
        const leased = (await q.leaseAsync!("w1"))!;
        await q.completeAsync!(leased.leaseId);
      }
      const acquired = leaseStore.acquire({ tenantId: "pg16-bench", ownerId: "n1", nowMs: 1_000, ttlMs: 30_000 })!;
      const renewCount = 120;
      for (let i = 0; i < renewCount; i += 1) {
        await leaseStore.renewAsync!({ tenantId: "pg16-bench", ownerId: "n1", token: acquired.token, nowMs: 1_000 + i, ttlMs: 30_000 });
      }
      const elapsedSec = (performance.now() - started) / 1000;
      loopDelay.disable();

      const totalOps = itemCount * 3 + renewCount;
      const opsPerSec = totalOps / elapsedSec;
      const maxBlockMs = loopDelay.max / 1e6;
      console.info(`[pg16-bench] ${totalOps} ops in ${elapsedSec.toFixed(3)}s = ${opsPerSec.toFixed(1)} ops/s, max event-loop block = ${maxBlockMs.toFixed(2)}ms`);
      expect(opsPerSec).toBeGreaterThanOrEqual(300);
      expect(maxBlockMs).toBeLessThanOrEqual(10);
    } finally {
      qStore.close();
      leaseStore.close();
    }
  });
});
