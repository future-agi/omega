import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTenantLeasePostgresStore } from "./harness-os/tenant-lease/postgres-store.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A stand-in psql that records argv and PGPASSWORD, then fails like a psql with no server. */
function fakePsql(): { command: string; recorded: () => string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omega-lease-psql-"));
  dirs.push(dir);
  const out = path.join(dir, "seen.txt");
  const command = path.join(dir, "psql");
  writeFileSync(command, `#!/bin/sh\necho "argv: $@" > "${out}"\necho "env: $PGPASSWORD" >> "${out}"\necho "could not connect" >&2\nexit 2\n`);
  chmodSync(command, 0o755);
  return { command, recorded: () => readFileSync(out, "utf8") };
}

describe("Postgres tenant lease store: psql secret handling", () => {
  it.each([
    ["URI userinfo", "postgres://omega:s3cret-pw@db.internal:5432/leases", "postgres://omega@db.internal:5432/leases"],
    [
      "URI query parameter",
      "postgresql://omega@db.internal/leases?sslmode=require&password=s3cret-pw",
      "postgresql://omega@db.internal/leases?sslmode=require"
    ]
  ])("keeps a password given as %s out of argv and the error, and passes it as PGPASSWORD", (_label, connectionString, dbname) => {
    const psql = fakePsql();
    let message = "";
    try {
      createTenantLeasePostgresStore({ connectionString, psqlCommand: psql.command });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/Postgres tenant lease query failed/);
    expect(message).not.toContain("s3cret-pw");
    const seen = psql.recorded();
    const argv = seen.slice(0, seen.lastIndexOf("\nenv: "));
    expect(argv).toContain(`--dbname ${dbname}`);
    expect(argv).not.toContain("s3cret-pw");
    expect(seen.slice(seen.lastIndexOf("\nenv: ") + 1).trim()).toBe("env: s3cret-pw");
  });
});
