// Every harness Postgres bridge keeps the connection string's password out of psql's argv and out of
// its errors (known issue "the Postgres lease store leaks its password to the process list"). A
// stand-in psql records its argv and PGPASSWORD, so no database is needed.

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  DEFAULT_POSTGRES_STATEMENT_TIMEOUT_MS,
  PostgresStatementTimeoutError,
  closePostgresBridgePools,
  psqlFailureSummary,
  runPostgresStatementAsync,
  runPsqlStatement,
  warmPostgresBridge
} from "./harness-os/runtime/psql-bridge.js";
import { createTenantLeasePostgresStore } from "./harness-os-tenant-lease.js";
import { createWorkQueuePostgresEventStore } from "./harness-os-process-queue.js";

const PASSWORD = "s3cret-password";
const CONNECTION = `postgres://omega:${PASSWORD}@db.internal:5432/leases?sslmode=require`;

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A psql stand-in: records argv + PGPASSWORD, then prints `stdout` or fails with a psql-like error. */
function fakePsql(mode: "ok" | "fail"): { command: string; argvFile: string; envFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "omega-psql-bridge-"));
  dirs.push(dir);
  const argvFile = join(dir, "argv.txt");
  const envFile = join(dir, "env.txt");
  const command = join(dir, "psql");
  const tail =
    mode === "ok"
      ? `echo '[]'\nexit 0\n`
      : `echo "psql: error: connection to server at \\"db.internal\\" failed" >&2\nexit 2\n`;
  writeFileSync(command, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argvFile}"\nprintf '%s' "$PGPASSWORD" > "${envFile}"\n${tail}`);
  chmodSync(command, 0o755);
  return { command, argvFile, envFile };
}

describe.skipIf(process.platform === "win32")("psql bridge", () => {
  it("passes the password as PGPASSWORD and a password-free --dbname", () => {
    const psql = fakePsql("ok");
    expect(runPsqlStatement({ command: psql.command, connectionString: CONNECTION, statement: "SELECT 1" }).trim()).toBe("[]");
    const argv = readFileSync(psql.argvFile, "utf8");
    expect(argv).not.toContain(PASSWORD);
    expect(argv).toContain("postgres://omega@db.internal:5432/leases?sslmode=require");
    expect(readFileSync(psql.envFile, "utf8")).toBe(PASSWORD);
  });

  it("keeps the password and the connection string out of a failure", () => {
    const psql = fakePsql("fail");
    let message = "";
    try {
      runPsqlStatement({ command: psql.command, connectionString: CONNECTION, statement: "SELECT 1" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/psql exited with status 2: psql: error: connection to server/);
    expect(message).not.toContain(PASSWORD);
    expect(message).not.toContain("--dbname");
  });

  it("the tenant lease store and the work-queue store use it", () => {
    for (const open of [
      (command: string) => createTenantLeasePostgresStore({ connectionString: CONNECTION, psqlCommand: command }),
      (command: string) => createWorkQueuePostgresEventStore({ connectionString: CONNECTION, psqlCommand: command }).load()
    ]) {
      const psql = fakePsql("fail");
      let message = "";
      try {
        open(psql.command);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("psql exited with status 2");
      expect(message).not.toContain(PASSWORD);
      expect(readFileSync(psql.argvFile, "utf8")).not.toContain(PASSWORD);
      expect(readFileSync(psql.envFile, "utf8")).toBe(PASSWORD);
    }
  });
});

describe("psqlFailureSummary", () => {
  it("redacts every secret, longest first", () => {
    const error = Object.assign(new Error(`Command failed: psql --dbname ${CONNECTION}`), {
      status: 1,
      stderr: `FATAL: password authentication failed (${CONNECTION}) pw=${PASSWORD}`
    });
    const summary = psqlFailureSummary(error, [CONNECTION, PASSWORD]);
    expect(summary).toBe("psql exited with status 1: FATAL: password authentication failed ([redacted]) pw=[redacted]");
  });

  it("reports a spawn failure by code", () => {
    expect(psqlFailureSummary(Object.assign(new Error("spawnSync psql ENOENT"), { code: "ENOENT" }), [])).toBe(
      "psql could not be run (ENOENT)"
    );
  });
});

describe("statement timeout & warm bridge", () => {
  it("defaults timeout to 10_000ms and rejects invalid values", () => {
    expect(DEFAULT_POSTGRES_STATEMENT_TIMEOUT_MS).toBe(10_000);
    expect(() =>
      runPsqlStatement({ command: "psql", connectionString: CONNECTION, statement: "SELECT 1", timeoutMs: 0 })
    ).toThrow(/positive finite/);
  });

  it("throws typed PostgresStatementTimeoutError on subprocess timeout with secret redaction", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-psql-timeout-"));
    dirs.push(dir);
    const command = join(dir, "psql");
    writeFileSync(command, "#!/bin/sh\nsleep 2\n");
    chmodSync(command, 0o755);

    let caught: unknown;
    try {
      runPsqlStatement({ command, connectionString: CONNECTION, statement: "SELECT 1", timeoutMs: 50 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PostgresStatementTimeoutError);
    expect((caught as PostgresStatementTimeoutError).code).toBe("statement_timeout");
    expect((caught as PostgresStatementTimeoutError).timeoutMs).toBe(50);
    expect((caught as Error).message).not.toContain(PASSWORD);
  });

  it("throws typed PostgresStatementTimeoutError on async bridge stall without crashing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-psql-async-timeout-"));
    dirs.push(dir);
    const command = join(dir, "psql");
    writeFileSync(command, "#!/bin/sh\nsleep 2\n");
    chmodSync(command, 0o755);
    await expect(
      runPostgresStatementAsync({ command, connectionString: CONNECTION, statement: "SELECT 1", timeoutMs: 40 })
    ).rejects.toBeInstanceOf(PostgresStatementTimeoutError);
    expect(await warmPostgresBridge({ connectionString: CONNECTION, command, timeoutMs: 5000 })).toBe(false);
    closePostgresBridgePools();
  });
});
