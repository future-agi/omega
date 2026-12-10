// The one `psql` invocation shared by the harness's Postgres bridges (tenant leases, work queue,
// process kernel, promotion ledger, society store, machine node registry).
//
// Nothing secret goes in argv: any local user can read another process's command line, and
// `execFileSync` copies the command line into the error it throws. The connection string's password
// is split off and handed to psql as `PGPASSWORD` (the variable libpq reads), `--dbname` gets the
// password-free connection, and the error message is built from psql's stderr with the password and
// the original connection string redacted. This is the transport the memory event store and the
// pgvector client already use (`splitPostgresConnectionPassword` in `@omega/memory/event-log`).

import { execFileSync } from "node:child_process";

import { splitPostgresConnectionPassword } from "@omega/memory/event-log";

/** One statement for {@link runPsqlStatement}. */
export interface PsqlStatementInput {
  /** The psql binary (or a wrapper with psql's flags). */
  readonly command: string;
  /** A libpq connection string, URI or key=value form, possibly carrying a password. */
  readonly connectionString: string;
  /** The SQL to run (passed with `--command`). */
  readonly statement: string;
}

const REDACTED = "[redacted]";

/**
 * Run one statement through psql and return its stdout. Throws an `Error` whose message never
 * contains the connection string's password or the connection string itself.
 */
export function runPsqlStatement(input: PsqlStatementInput): string {
  const { connection, password } = splitPostgresConnectionPassword(input.connectionString);
  try {
    return execFileSync(
      input.command,
      [
        "--no-psqlrc",
        "--set",
        "ON_ERROR_STOP=1",
        "--tuples-only",
        "--no-align",
        "--dbname",
        connection,
        "--command",
        input.statement
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 50 * 1024 * 1024,
        ...(password !== undefined ? { env: { ...process.env, PGPASSWORD: password } } : {})
      }
    );
  } catch (error) {
    throw new Error(psqlFailureSummary(error, [input.connectionString, connection, password]));
  }
}

/**
 * Summarize a failed psql run without the command line: the exit status and psql's stderr (or the
 * spawn error's code), with every given secret replaced by `[redacted]`.
 */
export function psqlFailureSummary(error: unknown, secrets: readonly (string | undefined)[]): string {
  const failure = error as { status?: unknown; code?: unknown; stderr?: unknown; message?: unknown };
  const stderr = typeof failure?.stderr === "string" ? failure.stderr.trim() : Buffer.isBuffer(failure?.stderr) ? failure.stderr.toString("utf8").trim() : "";
  let summary: string;
  if (typeof failure?.status === "number") {
    summary = `psql exited with status ${failure.status}${stderr.length > 0 ? `: ${stderr}` : ""}`;
  } else if (typeof failure?.code === "string") {
    summary = `psql could not be run (${failure.code})${stderr.length > 0 ? `: ${stderr}` : ""}`;
  } else {
    summary = stderr.length > 0 ? stderr : "psql failed";
  }
  // Longest first, so a connection string is replaced whole before its password inside it.
  const ordered = secrets.filter((secret): secret is string => typeof secret === "string" && secret.length > 0);
  ordered.sort((a, b) => b.length - a.length);
  for (const secret of ordered) {
    summary = summary.split(secret).join(REDACTED);
  }
  return summary;
}
