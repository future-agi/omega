/**
 * LIVE Postgres proof for the tenant lease plane.
 *
 * The SQLite suite proves two writers on ONE host. This proves the backend that spans HOSTS, which
 * is the one the multi-server claim actually rests on. It boots a REAL, throwaway PostgreSQL
 * container, opens two independent store handles against it, and runs the SAME shared conformance
 * suite the SQLite backend passes - so "both backends honour one contract" is executed, not asserted.
 *
 * EVIDENCE CLASS: this is a live-infrastructure test, not a fixture. When Docker is unavailable it
 * SKIPS LOUDLY rather than passing quietly - a green suite that silently proved nothing about
 * Postgres would be exactly the kind of evidence-class laundering the repo rules forbid.
 *
 * The container is owned by this test: a unique name and forced removal (including its anonymous
 * volume) in teardown. It never touches a container it did not create.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { postgresStartupFailure } from "../test/postgres-startup-diagnostics.js";

import {
  createTenantLeasePostgresStore,
  parseRows,
  renderSql,
  runTenantLeaseConformance,
  summarizeTenantLeaseConformance,
  TenantLeaseError,
  type TenantLeasePostgresQueryClient,
  type TenantLeaseStore
} from "./harness-os-tenant-lease.js";

const IMAGE = "postgres:16";
const RUN_ID = randomBytes(6).toString("hex");
const CONTAINER = `omega-tenant-lease-test-${RUN_ID}`;
const DB = "omega_lease_test";
const READY_TIMEOUT_MS = 90_000;
/** Resolved INSIDE the container by the wrapped psql, so 127.0.0.1 is the database's own host. */
const IN_CONTAINER_CONNECTION = `postgresql://postgres:omega-test@127.0.0.1:5432/${DB}`;

/**
 * A `psqlCommand` that reaches the psql INSIDE the throwaway container. This is what lets the
 * DEFAULT bridge ({@link createTenantLeasePostgresStore} with `connectionString`, i.e. the real
 * `PsqlTenantLeaseClient`) execute its own code end-to-end — renderSql, the DDL passthrough class,
 * the CTE row wrapper, and row parsing — with no host psql install and no test-side client copy.
 */
function psqlBridgeWrapper(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omega-psql-bridge-"));
  const script = path.join(dir, "psql-in-container.sh");
  writeFileSync(script, `#!/bin/sh\nexec docker exec -i -e PGPASSWORD ${CONTAINER} psql "$@"\n`, { mode: 0o755 });
  wrapperDirs.push(dir);
  return script;
}
const wrapperDirs: string[] = [];

function dockerAvailable(): boolean {
  if (process.env["OMEGA_TENANT_LEASE_PG_TEST"] === "0") {
    return false;
  }
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000
    });
    return true;
  } catch {
    return false;
  }
}

/** Reach psql INSIDE the container, so the host needs no Postgres client installed. */
function containerPsqlClient(): TenantLeasePostgresQueryClient {
  return {
    query(sql, params = []) {
      const rendered = renderSql(sql, params);
      const isDdl = /^\s*(BEGIN|CREATE|DROP|ALTER)\b/i.test(sql);
      const statement = isDdl
        ? rendered
        : `WITH q AS (${rendered.trim().replace(/;\s*$/u, "")}) ` +
          `SELECT coalesce(json_agg(row_to_json(q)), '[]'::json)::text FROM q`;
      let output: string;
      try {
        output = execFileSync(
          "docker",
          [
            "exec",
            "-i",
            CONTAINER,
            "psql",
            "--no-psqlrc",
            "-v",
            "ON_ERROR_STOP=1",
            "--tuples-only",
            "--no-align",
            "-U",
            "postgres",
            "-d",
            DB,
            "-c",
            statement
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 50 * 1024 * 1024 }
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new TenantLeaseError("store_unavailable", `live postgres query failed: ${detail}`);
      }
      return isDdl ? [] : parseRows(output);
    }
  };
}

const enabled = dockerAvailable();
let booted = false;
let bootFailure: string | undefined;

describe.skipIf(!enabled)("tenant lease: LIVE Postgres, two servers across hosts", () => {
  beforeAll(() => {
    let lastReadinessError: unknown;
    try {
      execFileSync(
        "docker",
        [
          "run",
          "-d",
          "--name",
          CONTAINER,
          "--label",
          "omega.multinode.demo=1",
          "--label",
          `omega.multinode.run=${RUN_ID}`,
          "-e",
          "POSTGRES_PASSWORD=omega-test",
          "-e",
          `POSTGRES_DB=${DB}`,
          IMAGE
        ],
        { stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }
      );
      const deadline = Date.now() + READY_TIMEOUT_MS;
      let ready = false;
      while (Date.now() < deadline) {
        try {
          // Same two-phase `postgres:16` boot as harness-os-tenant-lease-multiserver.test.ts: the
          // entrypoint's temporary init server listens on the socket only, so socket `pg_isready`
          // (which also does not check that the database exists) goes green against a server that
          // is about to shut down. Only the final server listens on TCP; and because the workload
          // uses the socket, a real query through it must succeed too.
          execFileSync("docker", ["exec", CONTAINER, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", DB], {
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 10_000
          });
          execFileSync(
            "docker",
            ["exec", "-i", CONTAINER, "psql", "--no-psqlrc", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", DB, "-c", "SELECT 1"],
            { stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 }
          );
          ready = true;
          break;
        } catch (error) {
          lastReadinessError = error;
          execFileSync("sh", ["-c", "sleep 1"], { stdio: "ignore" });
        }
      }
      if (!ready) {
        throw new Error(`postgres container ${CONTAINER} never became ready within ${READY_TIMEOUT_MS}ms`);
      }
      booted = true;
    } catch (error) {
      bootFailure = postgresStartupFailure(CONTAINER, error, lastReadinessError);
    }
  }, 180_000);

  afterAll(() => {
    try {
      execFileSync("docker", ["rm", "-f", "-v", CONTAINER], { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    } catch {
      // Best effort: remove this retained container and its anonymous data volume.
    }
    // Braces: label-scoped removal of anything THIS run created (never a container we did not label).
    try {
      const ids = execFileSync("docker", ["ps", "-aq", "--filter", `label=omega.multinode.run=${RUN_ID}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000
      })
        .split(/\s+/u)
        .filter((id) => id.length > 0);
      for (const id of ids) {
        execFileSync("docker", ["rm", "-f", "-v", id], { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
      }
    } catch {
      // Best effort.
    }
    for (const dir of wrapperDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("boots a real Postgres for the proof", () => {
    expect(bootFailure, `live Postgres boot failed: ${bootFailure ?? ""}`).toBeUndefined();
    expect(booted).toBe(true);
  });

  it("passes the SAME conformance suite the SQLite backend passes", () => {
    expect(booted).toBe(true);
    const client = containerPsqlClient();
    // ONE prefix for the whole run: both handles must land on the SAME tables, or the suite would
    // "pass" two servers that never actually shared a control plane.
    const tablePrefix = `lease_${randomBytes(3).toString("hex")}`;
    const report = runTenantLeaseConformance({
      label: "postgres:live",
      // Two handles, one shared server - the multi-host shape, not two objects in one process.
      openStore: () => createTenantLeasePostgresStore({ client, tablePrefix })
    });
    // eslint-disable-next-line no-console
    console.log(`[tenant-lease] ${summarizeTenantLeaseConformance(report)}`);
    expect(report.supportsMultiWriter).toBe(true);
    expect(report.failed, summarizeTenantLeaseConformance(report)).toBe(0);
    expect(report.passed).toBe(report.total);
  }, 120_000);

  it("passes the SAME conformance suite through the DEFAULT psql bridge (PsqlTenantLeaseClient's real code)", () => {
    expect(booted).toBe(true);
    // No injected client: `connectionString` + `psqlCommand` exercise the default bridge itself —
    // renderSql parameter substitution, the BEGIN/CREATE passthrough class for `setup()`'s advisory-
    // locked DDL script, the CTE json_agg row wrapper, and parseRows — end-to-end against a live
    // server. Until this test, that code path had never executed anywhere.
    const psqlCommand = psqlBridgeWrapper();
    const tablePrefix = `bridge_${randomBytes(3).toString("hex")}`;
    const report = runTenantLeaseConformance({
      label: "postgres:default-psql-bridge",
      openStore: () =>
        createTenantLeasePostgresStore({
          connectionString: IN_CONTAINER_CONNECTION,
          psqlCommand,
          tablePrefix
        })
    });
    // eslint-disable-next-line no-console
    console.log(`[tenant-lease] ${summarizeTenantLeaseConformance(report)}`);
    expect(report.supportsMultiWriter).toBe(true);
    expect(report.failed, summarizeTenantLeaseConformance(report)).toBe(0);
    expect(report.passed).toBe(report.total);
  }, 300_000);

  it("P1 on real Postgres: a stalled owner's write is refused by the database itself", () => {
    expect(booted).toBe(true);
    const client = containerPsqlClient();
    const prefix = `p1_${randomBytes(3).toString("hex")}`;
    const serverA: TenantLeaseStore = createTenantLeasePostgresStore({ client, tablePrefix: prefix });
    const serverB: TenantLeaseStore = createTenantLeasePostgresStore({ client, tablePrefix: prefix });
    try {
      const now = 1_800_000_000_000;
      const ttlMs = 30_000;
      const aLease = serverA.acquire({ tenantId: "acme", ownerId: "node-a", nowMs: now, ttlMs });
      expect(aLease).toBeDefined();
      serverA.appendFenced({
        tenantId: "acme",
        ownerId: "node-a",
        token: aLease?.token ?? 0,
        nowMs: now,
        payload: { landed: "before-the-stall" }
      });

      const bLease = serverB.acquire({ tenantId: "acme", ownerId: "node-b", nowMs: now + ttlMs + 1, ttlMs });
      expect(bLease?.token).toBeGreaterThan(aLease?.token ?? 0);

      let refusal: TenantLeaseError | undefined;
      try {
        serverA.appendFenced({
          tenantId: "acme",
          ownerId: "node-a",
          token: aLease?.token ?? 0,
          nowMs: now + 1,
          payload: { landed: "must-never" }
        });
      } catch (error) {
        refusal = error as TenantLeaseError;
      }
      expect(refusal?.code).toBe("fenced_out");
      expect(refusal?.currentOwnerId).toBe("node-b");

      const journal = serverB.readFenced("acme");
      expect(journal).toHaveLength(1);
      expect(journal[0]?.payload).toEqual({ landed: "before-the-stall" });
    } finally {
      serverA.close();
      serverB.close();
    }
  }, 120_000);
});

describe.skipIf(enabled)("tenant lease: LIVE Postgres (skipped)", () => {
  it("reports loudly that the multi-host backend was NOT proven here", () => {
    // eslint-disable-next-line no-console
    console.warn(
      "[tenant-lease] LIVE POSTGRES PROOF SKIPPED: Docker unavailable (or OMEGA_TENANT_LEASE_PG_TEST=0). " +
        "The multi-HOST backend is UNPROVEN in this run; only the SQLite (single-host) backend was executed."
    );
    expect(enabled).toBe(false);
  });
});
