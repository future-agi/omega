/**
 * LIVE Postgres proof for the durable work queue's Postgres event store.
 *
 * `harness-os-process-queue.test.ts` drives `createWorkQueuePostgresEventStore` through an in-memory
 * stand-in client, which proves the queue's replay but nothing about SQL a real server accepts. This
 * file boots a REAL, throwaway `postgres:16` container and runs the store through its DEFAULT `psql`
 * bridge (`connectionString` + `psqlCommand`, i.e. the real `PsqlWorkQueueClient`: DDL, parameter
 * rendering, row parsing), with restarts that rehydrate from the server.
 *
 * EVIDENCE CLASS: live infrastructure, same pattern as `harness-os-tenant-lease-postgres.test.ts`.
 * Without Docker (or with OMEGA_WORK_QUEUE_PG_TEST=0) it SKIPS LOUDLY rather than passing quietly.
 * The container is owned by this test: a unique name, labels, and forced removal in teardown.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { postgresStartupFailure } from "../test/postgres-startup-diagnostics.js";
import {
  createWorkQueue,
  createWorkQueuePostgresEventStore,
  type WorkQueueOptions
} from "./harness-os/process-queue/index.js";

const IMAGE = "postgres:16";
const RUN_ID = randomBytes(6).toString("hex");
const CONTAINER = `omega-work-queue-pg-test-${RUN_ID}`;
const DB = "omega_queue_test";
const READY_TIMEOUT_MS = 90_000;
/** Resolved INSIDE the container by the wrapped psql, so 127.0.0.1 is the database's own host. */
const IN_CONTAINER_CONNECTION = `postgresql://postgres:omega-test@127.0.0.1:5432/${DB}`;
const T0 = 1_000;

function dockerAvailable(): boolean {
  if (process.env["OMEGA_WORK_QUEUE_PG_TEST"] === "0") return false;
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], { stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

const wrapperDirs: string[] = [];
/** A `psqlCommand` that runs the psql INSIDE the container, so the host needs no Postgres client. */
function psqlBridgeWrapper(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omega-work-queue-psql-"));
  const script = path.join(dir, "psql-in-container.sh");
  writeFileSync(script, `#!/bin/sh\nexec docker exec -i ${CONTAINER} psql "$@"\n`, { mode: 0o755 });
  wrapperDirs.push(dir);
  return script;
}

function containerSql(statement: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", CONTAINER, "psql", "--no-psqlrc", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", DB, "-t", "-A", "-c", statement],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }
  ).trim();
}

function mints(prefix = ""): Pick<WorkQueueOptions, "mintItemId" | "mintLeaseId"> {
  let itemN = 0;
  let leaseN = 0;
  return { mintItemId: () => `${prefix}item-${(itemN += 1)}`, mintLeaseId: () => `${prefix}lease-${(leaseN += 1)}` };
}

const enabled = dockerAvailable();
let booted = false;
let bootFailure: string | undefined;

describe.skipIf(!enabled)("work queue: Postgres event store against a LIVE Postgres", () => {
  beforeAll(() => {
    let lastReadinessError: unknown;
    try {
      execFileSync(
        "docker",
        [
          "run", "-d", "--name", CONTAINER,
          "--label", "omega.multinode.demo=1", "--label", `omega.multinode.run=${RUN_ID}`,
          "-e", "POSTGRES_PASSWORD=omega-test", "-e", `POSTGRES_DB=${DB}`,
          IMAGE
        ],
        { stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }
      );
      const deadline = Date.now() + READY_TIMEOUT_MS;
      while (Date.now() < deadline) {
        try {
          // The image's init server listens on the socket only; wait for the final server on TCP,
          // then prove a real query through the socket too (see harness-os-tenant-lease-postgres.test.ts).
          execFileSync("docker", ["exec", CONTAINER, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", DB], {
            stdio: ["ignore", "pipe", "pipe"], timeout: 10_000
          });
          containerSql("SELECT 1");
          booted = true;
          break;
        } catch (error) {
          lastReadinessError = error;
          execFileSync("sh", ["-c", "sleep 1"], { stdio: "ignore" });
        }
      }
      if (!booted) throw new Error(`postgres container ${CONTAINER} never became ready within ${READY_TIMEOUT_MS}ms`);
    } catch (error) {
      bootFailure = postgresStartupFailure(CONTAINER, error, lastReadinessError);
    }
  }, 180_000);

  afterAll(() => {
    try {
      execFileSync("docker", ["rm", "-f", "-v", CONTAINER], { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    } catch {
      // Best effort: remove this run's container and its anonymous volume.
    }
    for (const dir of wrapperDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  }, 90_000);

  it("boots a real Postgres for the proof", () => {
    expect(bootFailure, `live Postgres boot failed: ${bootFailure ?? ""}`).toBeUndefined();
    expect(booted).toBe(true);
  });

  it("persists events through the default psql bridge and rehydrates the queue after restarts", () => {
    expect(booted).toBe(true);
    const psqlCommand = psqlBridgeWrapper();
    const table = `events_${randomBytes(3).toString("hex")}`;
    const open = () => createWorkQueuePostgresEventStore({ connectionString: IN_CONTAINER_CONNECTION, psqlCommand, schema: "omega_q", table });
    // A payload whose text would break naive quoting: quotes, dollar signs, a backslash, a newline, non-Latin text.
    const tricky = { note: "it's $1 and $$ \\ \"q\"\nnext line — 日本語" };

    const first = createWorkQueue({ eventStore: open(), ...mints(), now: () => 0, leaseVisibilityMs: 60_000 });
    first.enqueue({ idempotencyKey: "pg-a", kind: "society-work", tenantId: "soc-a", payload: tricky }, { now: T0 });
    first.enqueue({ idempotencyKey: "pg-b", kind: "society-work", tenantId: "soc-b", payload: { workItemId: "pg-b" } }, { now: T0 + 1 });
    const done = first.lease("worker-a", { now: T0 + 2 })!;
    first.complete(done.leaseId, { now: T0 + 3 });
    const held = first.lease("worker-b", { now: T0 + 4 })!;
    const beforeRestart = first.list();
    first.close?.();

    // The rows are on the server, in order, with typed columns filled in.
    expect(containerSql(`SELECT count(*) FROM omega_q.${table}`)).toBe("5");
    expect(containerSql(`SELECT string_agg(event_type, ',' ORDER BY event_seq) FROM omega_q.${table}`))
      .toBe("enqueued,enqueued,leased,completed,leased");
    expect(containerSql(`SELECT tenant_id FROM omega_q.${table} ORDER BY event_seq LIMIT 1`)).toBe("soc-a");

    const second = createWorkQueue({ eventStore: open(), ...mints("r-"), now: () => 0, leaseVisibilityMs: 60_000 });
    expect(second.list()).toEqual(beforeRestart);
    expect(second.get(beforeRestart[0]!.id)?.payload).toEqual(tricky);
    expect(second.get(held.item.id)?.state).toBe("leased");
    expect(second.enqueue({ idempotencyKey: "pg-a", kind: "society-work", tenantId: "soc-a", payload: {} }, { now: T0 + 5 }).deduped).toBe(true);
    second.complete(held.leaseId, { now: T0 + 6 });
    second.close?.();

    const third = createWorkQueue({ eventStore: open(), ...mints("rr-"), now: () => 0, leaseVisibilityMs: 60_000 });
    expect(third.get(held.item.id)?.state).toBe("done");
    expect(third.listEvents()).toHaveLength(6);
    third.close?.();
  }, 120_000);

  it("reports a corrupt row instead of replaying it", () => {
    expect(booted).toBe(true);
    const psqlCommand = psqlBridgeWrapper();
    const table = `events_${randomBytes(3).toString("hex")}`;
    const open = () => createWorkQueuePostgresEventStore({ connectionString: IN_CONTAINER_CONNECTION, psqlCommand, table });
    const queue = createWorkQueue({ eventStore: open(), ...mints(), now: () => 0 });
    queue.enqueue({ idempotencyKey: "x", kind: "k", payload: {} }, { now: T0 });
    queue.close?.();
    containerSql(`UPDATE public.${table} SET payload_json = '{"not":"an event"}'::jsonb`);
    expect(() => createWorkQueue({ eventStore: open(), ...mints(), now: () => 0 })).toThrow(/corrupt row at index 0/);
  }, 120_000);
});

describe.skipIf(enabled)("work queue: LIVE Postgres (skipped)", () => {
  it("reports loudly that the Postgres event store was NOT proven here", () => {
    // eslint-disable-next-line no-console
    console.warn(
      "[work-queue] Docker unavailable (or OMEGA_WORK_QUEUE_PG_TEST=0): the Postgres event store was NOT " +
        "exercised against a real server in this run."
    );
    expect(enabled).toBe(false);
  });
});
