/**
 * Child process for `harness-os-tenant-lease-concurrency.test.ts` - NOT a test file.
 *
 * The tenant-lease stores are SYNCHRONOUS by construction, so N open() calls inside one process
 * serialize no matter how they are scheduled; only separate OS processes can collide on first boot
 * the way N replicas do. The parent spawns SIX of these, each of which:
 *
 *   1. prints `READY` and then spins until the gate file appears (a start barrier - process spawn
 *      times vary by hundreds of ms, and a barrier is what turns six children into six replicas
 *      hitting an empty control plane at the same instant),
 *   2. opens the store under test - the real `@omega/core` open path, nothing re-implemented,
 *   3. prints ONE JSON line `{ok, pid, startMs, endMs, error?}` so the parent can both check the
 *      outcome and PROVE the open() windows overlapped.
 *
 * Modes (argv[2]):
 *   sqlite    argv[3] = database file path shared by all children.
 *   postgres  argv[3] = docker container name, argv[4] = database, argv[5] = table prefix.
 *             The client is `psql` inside the container (same shape as the live Postgres suite),
 *             so the host needs no Postgres client installed.
 *
 * Run with `node --import tsx` from the package root (the parent does this) - plain `node` cannot
 * resolve the `.js`-specifier TypeScript sources.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

import {
  createTenantLeasePostgresStore,
  createTenantLeaseSqliteStore,
  parseRows,
  renderSql,
  TenantLeaseError,
  type TenantLeasePostgresQueryClient,
  type TenantLeaseStore
} from "./harness-os-tenant-lease.js";

function emit(result: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function spinSleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Same docker-exec psql shape as `harness-os-tenant-lease-postgres.test.ts`. */
function containerPsqlClient(container: string, database: string): TenantLeasePostgresQueryClient {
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
            container,
            "psql",
            "--no-psqlrc",
            "-v",
            "ON_ERROR_STOP=1",
            "--tuples-only",
            "--no-align",
            "-U",
            "postgres",
            "-d",
            database,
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

function main(): void {
  const mode = process.argv[2] ?? "";
  const gateFile = process.env["OMEGA_RACE_GATE"] ?? "";
  if (gateFile.length === 0) {
    emit({ ok: false, pid: process.pid, error: "OMEGA_RACE_GATE not set" });
    process.exit(2);
  }

  // Barrier: announce readiness, then wait for the parent to open the gate.
  process.stdout.write("READY\n");
  const gateDeadline = Date.now() + 60_000;
  while (!existsSync(gateFile)) {
    if (Date.now() > gateDeadline) {
      emit({ ok: false, pid: process.pid, error: "gate never opened" });
      process.exit(2);
    }
    spinSleepMs(2);
  }

  const startMs = Date.now();
  let store: TenantLeaseStore | undefined;
  try {
    if (mode === "sqlite") {
      // No explicit timeoutMs: the point is that the DEFAULT now survives a concurrent first boot.
      store = createTenantLeaseSqliteStore({ databasePath: String(process.argv[3] ?? "") });
    } else if (mode === "postgres") {
      const container = String(process.argv[3] ?? "");
      const database = String(process.argv[4] ?? "");
      const tablePrefix = String(process.argv[5] ?? "");
      store = createTenantLeasePostgresStore({
        client: containerPsqlClient(container, database),
        tablePrefix
      });
    } else {
      emit({ ok: false, pid: process.pid, error: `unknown mode: ${mode}` });
      process.exit(2);
    }
    const endMs = Date.now();
    store.close();
    emit({ ok: true, pid: process.pid, startMs, endMs });
    process.exit(0);
  } catch (error) {
    const endMs = Date.now();
    try {
      store?.close();
    } catch {
      // The failure being reported is the open, not the close.
    }
    emit({
      ok: false,
      pid: process.pid,
      startMs,
      endMs,
      error: error instanceof Error ? error.message : String(error)
    });
    process.exit(1);
  }
}

main();
