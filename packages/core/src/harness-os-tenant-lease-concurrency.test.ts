/**
 * FIRST-BOOT CONCURRENCY: N stores open against an EMPTY control plane at the same instant.
 *
 * Three replicas started simultaneously against an empty database found two startup races that no
 * staggered test can see (the second process always finds the schema already there):
 *
 *   - Postgres: `CREATE TABLE IF NOT EXISTS` is not concurrency-safe - the losers die on
 *     `duplicate key value violates unique constraint "pg_type_typname_nsp_index"`. Reproduced
 *     before the fix with this exact harness: 21 of 24 racing sessions failed across three rounds.
 *     Fixed in `tenant-lease/postgres-store.ts` `setup()` with `pg_advisory_xact_lock` inside one
 *     transaction in ONE `query()` call.
 *   - SQLite: `PRAGMA journal_mode = WAL` needs a momentary exclusive lock, and the loser used to
 *     die SQLITE_BUSY. Fixed in `tenant-lease/sqlite-store.ts` with a default busy timeout plus a
 *     bounded creation-window retry.
 *
 * ## Why child processes, and how simultaneity is PROVEN rather than hoped for
 *
 * The stores are SYNCHRONOUS by construction, so `Promise.all` over six opens in this process would
 * serialize them and test nothing. Six OS processes are spawned instead
 * (`harness-os-tenant-lease-concurrency.child.ts`), held at a gate-file START BARRIER until all six
 * are loaded, then released at once. Each child reports its open() window `[startMs, endMs]`; the
 * suite computes the maximum number of simultaneously in-flight opens and REFUSES to pass unless at
 * least two overlapped - a run that accidentally serialized would fail rather than prove nothing.
 * Every round runs against a FRESH empty database/file, because only the creation window races.
 *
 * EVIDENCE CLASS: the Postgres half is a live-infrastructure test on a throwaway labelled
 * `postgres:16` container; without Docker it SKIPS LOUDLY rather than passing quietly.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { postgresStartupFailure } from "../test/postgres-startup-diagnostics.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(HERE, "..");
const CHILD_SCRIPT = path.join(HERE, "harness-os-tenant-lease-concurrency.child.ts");

const WORKERS = 6;
const ROUNDS = 3;

const RUN_ID = randomBytes(6).toString("hex");
const PG_IMAGE = "postgres:16";
const PG_CONTAINER = `omega-lease-race-${RUN_ID}`;
const PG_READY_TIMEOUT_MS = 90_000;

interface ChildResult {
  readonly ok: boolean;
  readonly pid: number;
  readonly startMs?: number;
  readonly endMs?: number;
  readonly error?: string;
}

interface RaceOutcome {
  readonly results: readonly ChildResult[];
  readonly exitCodes: readonly number[];
  readonly maxConcurrent: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Max number of `[startMs, endMs]` windows in flight at once - the simultaneity proof. */
function maxConcurrentWindows(results: readonly ChildResult[]): number {
  const events: [number, number][] = [];
  for (const result of results) {
    if (typeof result.startMs === "number" && typeof result.endMs === "number") {
      events.push([result.startMs, 1], [result.endMs + 1, -1]);
    }
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let inFlight = 0;
  let peak = 0;
  for (const [, delta] of events) {
    inFlight += delta;
    peak = Math.max(peak, inFlight);
  }
  return peak;
}

/**
 * Spawn WORKERS children, hold them at the barrier until ALL have printed READY, release them at
 * once, and collect one JSON result line each. Children run the real `@omega/core` open path via
 * tsx (the sources are `.js`-specifier TypeScript that plain `node` cannot load).
 */
async function raceChildren(childArgs: readonly string[], gateDir: string): Promise<RaceOutcome> {
  const gateFile = path.join(gateDir, `gate-${randomBytes(4).toString("hex")}`);
  const children = Array.from({ length: WORKERS }, () =>
    spawn(process.execPath, ["--import", "tsx", CHILD_SCRIPT, ...childArgs], {
      cwd: PACKAGE_ROOT,
      env: { ...process.env, OMEGA_RACE_GATE: gateFile },
      stdio: ["ignore", "pipe", "pipe"]
    })
  );
  const outs = children.map(() => "");
  const errs = children.map(() => "");
  children.forEach((child, index) => {
    child.stdout.on("data", (chunk) => {
      outs[index] += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      errs[index] += String(chunk);
    });
  });

  const readyDeadline = Date.now() + 60_000;
  while (!outs.every((out) => out.includes("READY"))) {
    if (Date.now() > readyDeadline) {
      children.forEach((child) => child.kill("SIGKILL"));
      throw new Error(`children never reached the barrier. stderr: ${JSON.stringify(errs)}`);
    }
    await sleep(10);
  }
  writeFileSync(gateFile, "go\n");

  const exitCodes = await Promise.all(
    children.map(
      (child) => new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? -1)))
    )
  );
  const results = outs.map((out, index) => {
    const line = out
      .split("\n")
      .filter((candidate) => candidate.trim().startsWith("{"))
      .pop();
    if (line === undefined) {
      throw new Error(`child ${index} (exit ${exitCodes[index]}) printed no result. stderr: ${errs[index]}`);
    }
    return JSON.parse(line) as ChildResult;
  });
  return { results, exitCodes, maxConcurrent: maxConcurrentWindows(results) };
}

function summarize(round: number, outcome: RaceOutcome): string {
  const windows = outcome.results
    .map((result) => `[${result.startMs ?? "?"}..${result.endMs ?? "?"} ${result.ok ? "ok" : `FAIL:${result.error}`}]`)
    .join(" ");
  return `round ${round}: maxConcurrent=${outcome.maxConcurrent} ${windows}`;
}

function expectAllSucceededWithOverlap(outcomes: readonly RaceOutcome[]): void {
  for (const [index, outcome] of outcomes.entries()) {
    // eslint-disable-next-line no-console
    console.log(`[tenant-lease race] ${summarize(index + 1, outcome)}`);
    const failures = outcome.results.filter((result) => !result.ok);
    expect(failures, `round ${index + 1} first-boot failures: ${JSON.stringify(failures)}`).toEqual([]);
    expect(outcome.exitCodes.every((code) => code === 0), `exit codes: ${outcome.exitCodes.join(",")}`).toBe(true);
    expect(outcome.results).toHaveLength(WORKERS);
  }
  // The simultaneity proof. Per-round would be stricter but can flake under host load; requiring it
  // across the run means a harness that quietly serialized every round cannot pass.
  const peak = Math.max(...outcomes.map((outcome) => outcome.maxConcurrent));
  expect(peak, "no two opens ever overlapped - this run proved nothing about concurrency").toBeGreaterThanOrEqual(2);
}

describe("tenant lease first boot: six processes, one EMPTY SQLite file", () => {
  it(
    `${WORKERS} simultaneous creators all survive, ${ROUNDS} rounds, fresh file each`,
    async () => {
      const workDir = mkdtempSync(path.join(os.tmpdir(), "omega-lease-race-sqlite-"));
      try {
        const outcomes: RaceOutcome[] = [];
        for (let round = 1; round <= ROUNDS; round += 1) {
          const databasePath = path.join(workDir, `round-${round}`, "leases.db");
          expect(existsSync(databasePath)).toBe(false);
          outcomes.push(await raceChildren(["sqlite", databasePath], workDir));
          expect(existsSync(databasePath)).toBe(true);
        }
        expectAllSucceededWithOverlap(outcomes);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    240_000
  );
});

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

function containerPsql(database: string, statement: string): string {
  return execFileSync(
    "docker",
    [
      "exec",
      "-i",
      PG_CONTAINER,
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
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 }
  );
}

const enabled = dockerAvailable();
let booted = false;
let bootFailure: string | undefined;

describe.skipIf(!enabled)("tenant lease first boot: six processes, one EMPTY Postgres database", () => {
  beforeAll(() => {
    let lastReadinessError: unknown;
    try {
      execFileSync(
        "docker",
        [
          "run",
          "-d",
          "--name",
          PG_CONTAINER,
          "--label",
          "omega.multinode.demo=1",
          "--label",
          `omega.multinode.run=${RUN_ID}`,
          "-e",
          "POSTGRES_PASSWORD=omega-race-test",
          "-e",
          "POSTGRES_DB=omega_race",
          PG_IMAGE
        ],
        { stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }
      );
      const deadline = Date.now() + PG_READY_TIMEOUT_MS;
      while (Date.now() < deadline) {
        try {
          // Same two-phase `postgres:16` boot as harness-os-tenant-lease-multiserver.test.ts: the
          // entrypoint's temporary init server listens on the socket only, so socket `pg_isready`
          // (which also does not check that the database exists) goes green against a server that
          // is about to shut down. Only the final server listens on TCP; and because the workload
          // uses the socket, a real query through it must succeed too.
          execFileSync("docker", ["exec", PG_CONTAINER, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "omega_race"], {
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 10_000
          });
          execFileSync(
            "docker",
            ["exec", "-i", PG_CONTAINER, "psql", "--no-psqlrc", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "omega_race", "-c", "SELECT 1"],
            { stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 }
          );
          booted = true;
          break;
        } catch (error) {
          lastReadinessError = error;
          execFileSync("sh", ["-c", "sleep 1"], { stdio: "ignore" });
        }
      }
      if (!booted) {
        throw new Error(`postgres container ${PG_CONTAINER} never became ready within ${PG_READY_TIMEOUT_MS}ms`);
      }
    } catch (error) {
      bootFailure = postgresStartupFailure(PG_CONTAINER, error, lastReadinessError);
    }
  }, 180_000);

  afterAll(() => {
    // Remove ONLY this run's container, by the name this run minted (it also carries this run's
    // label). Never touch anything else on the host.
    try {
      execFileSync("docker", ["rm", "-f", "-v", PG_CONTAINER], { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    } catch {
      // Best effort: remove this retained container and its anonymous data volume.
    }
  }, 90_000);

  it(
    `${WORKERS} simultaneous creators all survive, ${ROUNDS} rounds, fresh database each`,
    async () => {
      expect(bootFailure, `live Postgres boot failed: ${bootFailure ?? ""}`).toBeUndefined();
      expect(booted).toBe(true);
      const gateDir = mkdtempSync(path.join(os.tmpdir(), "omega-lease-race-pg-"));
      try {
        const tablePrefix = "lease_race";
        const outcomes: RaceOutcome[] = [];
        for (let round = 1; round <= ROUNDS; round += 1) {
          // A fresh database per round: only an EMPTY catalog has the creation window that races.
          const database = `omega_race_r${round}`;
          containerPsql("omega_race", `CREATE DATABASE ${database}`);
          outcomes.push(await raceChildren(["postgres", PG_CONTAINER, database, tablePrefix], gateDir));
          // The schema all six agreed on actually exists afterwards.
          const regclass = containerPsql(
            database,
            `SELECT to_regclass('public.${tablePrefix}s') IS NOT NULL AND ` +
              `to_regclass('public.${tablePrefix}_journal') IS NOT NULL`
          ).trim();
          expect(regclass, `round ${round}: schema missing after the race`).toBe("t");
        }
        expectAllSucceededWithOverlap(outcomes);
      } finally {
        rmSync(gateDir, { recursive: true, force: true });
      }
    },
    300_000
  );
});

describe.skipIf(enabled)("tenant lease first boot: Postgres race (skipped)", () => {
  it("reports loudly that the Postgres first-boot race was NOT exercised here", () => {
    // eslint-disable-next-line no-console
    console.warn(
      "[tenant-lease race] LIVE POSTGRES FIRST-BOOT RACE SKIPPED: Docker unavailable (or " +
        "OMEGA_TENANT_LEASE_PG_TEST=0). Only the SQLite first-boot race was executed in this run."
    );
    expect(enabled).toBe(false);
  });
});
