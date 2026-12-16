#!/usr/bin/env node
/**
 * Real PostgreSQL 16 benchmark for the durable work queue & tenant-lease renewal.
 * Verifies >= 300 ops/s throughput and <= 10ms max event-loop block on live Postgres.
 *
 * Usage:
 *   OMEGA_TEST_POSTGRES_URL=postgresql://omega:omega@127.0.0.1:5432/omega_test node bench/postgres-work-queue.mjs
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createWorkQueue } from "@omega/core";
import { createWorkQueuePostgresEventStore } from "../packages/core/dist/harness-os-process-queue.js";
import { createTenantLeasePostgresStore } from "../packages/core/dist/harness-os-tenant-lease.js";

const CONNECTION = process.env.OMEGA_TEST_POSTGRES_URL?.trim() ?? "";
const PSQL = process.env.OMEGA_TEST_PSQL?.trim() || "psql";
if (CONNECTION.length === 0) {
  console.error("Set OMEGA_TEST_POSTGRES_URL to run bench/postgres-work-queue.mjs against Postgres 16.");
  process.exit(2);
}

const SCHEMA = `omega_wq_bench_${process.pid}_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const ITEM_PAIRS = Number(process.env.OMEGA_PG_BENCH_ITEMS || 150); // 150 * 3 = 450 queue ops (enqueue+lease+complete)
const RENEW_OPS = Number(process.env.OMEGA_PG_BENCH_RENEWS || 150);

async function main() {
  const queueStore = createWorkQueuePostgresEventStore({
    connectionString: CONNECTION,
    schema: SCHEMA,
    table: "bench_queue_events",
    psqlCommand: PSQL
  });
  const leaseStore = createTenantLeasePostgresStore({
    connectionString: CONNECTION,
    schema: SCHEMA,
    tablePrefix: "bench_lease",
    psqlCommand: PSQL
  });

  try {
    const queue = createWorkQueue({ eventStore: queueStore, leaseVisibilityMs: 60_000 });
    // Warm up one op so first-query JIT/schema settle before steady-state bench.
    await queue.enqueueAsync({ idempotencyKey: "warm", kind: "bench", payload: { n: 0 } });
    const warmLease = await queue.leaseAsync("bench-w");
    await queue.completeAsync(warmLease.leaseId);

    const loopDelay = monitorEventLoopDelay({ resolution: 1 });
    loopDelay.enable();
    let maxTickDriftMs = 0;
    let lastTick = performance.now();
    const probe = setInterval(() => {
      const now = performance.now();
      const drift = Math.max(0, now - lastTick - 2);
      if (drift > maxTickDriftMs) maxTickDriftMs = drift;
      lastTick = now;
    }, 2);

    const started = performance.now();
    for (let i = 0; i < ITEM_PAIRS; i += 1) {
      await queue.enqueueAsync({ idempotencyKey: `item-${i}`, kind: "bench", tenantId: `t-${i % 4}`, payload: { i } });
      const leased = await queue.leaseAsync("bench-w");
      await queue.completeAsync(leased.leaseId);
    }

    const acquired = leaseStore.acquire({ tenantId: "bench-tenant", ownerId: "node-1", nowMs: 1_000, ttlMs: 30_000 });
    for (let i = 0; i < RENEW_OPS; i += 1) {
      const res = await leaseStore.renewAsync({ tenantId: "bench-tenant", ownerId: "node-1", token: acquired.token, nowMs: 1_000 + i, ttlMs: 30_000 });
      if (!res) throw new Error("Expected renewAsync to succeed");
    }
    const elapsedSec = (performance.now() - started) / 1000;
    clearInterval(probe);
    loopDelay.disable();

    const totalOps = ITEM_PAIRS * 3 + RENEW_OPS;
    const opsPerSec = totalOps / elapsedSec;
    const p99BlockMs = Number((loopDelay.percentile(99) / 1e6).toFixed(2));
    const maxLoopDelayMs = Number((loopDelay.max / 1e6).toFixed(2));
    const result = {
      schema: SCHEMA,
      totalOps,
      elapsedSec: Number(elapsedSec.toFixed(3)),
      opsPerSec: Number(opsPerSec.toFixed(1)),
      maxEventLoopBlockMs: maxLoopDelayMs,
      p99EventLoopBlockMs: p99BlockMs,
      maxTickDriftMs: Number(maxTickDriftMs.toFixed(2))
    };
    console.log(JSON.stringify(result, null, 2));
    if (opsPerSec < 300) {
      throw new Error(`Throughput ${opsPerSec.toFixed(1)} ops/s is below 300 ops/s`);
    }
    if (maxLoopDelayMs > 10) {
      throw new Error(`Max event loop block ${maxLoopDelayMs}ms exceeds 10ms`);
    }
  } finally {
    queueStore.close?.();
    leaseStore.close();
    try {
      execFileSync(PSQL, ["--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--dbname", CONNECTION, "--command", `DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`], {
        stdio: "ignore"
      });
    } catch {
      // best effort cleanup
    }
  }
}

await main();
