import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPsqlBridge } from "../backends/memory-pgvector-client.js";
import { createMemoryPostgresEventStore } from "./postgres-store.js";
import { OMEGA_MEMORY_EVENT_PROTOCOL, type MemoryEvent } from "./types.js";

/**
 * THE psql TRANSPORT MUST NOT PUT SECRETS IN argv.
 *
 * Any local user can read another process's argv (`ps -ef`, `/proc/<pid>/cmdline`), and `execFileSync`
 * copies the whole command line into the message of the error it throws. The default `psql` bridges
 * used to pass the connection string (password included) as `--dbname`/positional and, for the event
 * store, the rendered SQL (the full event payload) as `--command`. These cases run a fake `psql` that
 * records what it was handed and assert: argv carries neither the password nor the payload, stdin
 * carries the SQL, and the password arrives as `PGPASSWORD`, the variable libpq reads it from.
 */

const PASSWORD = "s3cr@t pw/x";
const URL_CONNECTION = `postgresql://omega:${encodeURIComponent(PASSWORD)}@db.internal:5432/memdb?sslmode=disable`;
const URL_WITHOUT_PASSWORD = "postgresql://omega@db.internal:5432/memdb?sslmode=disable";
const MARKER = "SECRET-MEMORY-CONTENT-7f3a";

interface PsqlCall {
  readonly argv: readonly string[];
  readonly pgpassword: string | null;
  readonly stdin: string;
}

let dir: string;
let psql: string;
let log: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omega-fake-psql-"));
  log = join(dir, "calls.jsonl");
  psql = join(dir, "psql");
  writeFileSync(
    psql,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      'let stdin = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => { stdin += chunk; });',
      'process.stdin.on("end", () => {',
      `  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), pgpassword: process.env.PGPASSWORD ?? null, stdin }) + "\\n");`,
      "});",
      ""
    ].join("\n")
  );
  chmodSync(psql, 0o755);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function calls(): PsqlCall[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as PsqlCall);
}

function event(): MemoryEvent {
  return {
    protocol: OMEGA_MEMORY_EVENT_PROTOCOL,
    id: "mev_test_1",
    seq: 0,
    kind: "observe",
    recordedAt: "2026-09-23T00:00:00.000Z",
    scope: { id: "user:alice", scope: "user" } as MemoryEvent["scope"],
    producer: { id: "agent-1", source: "runtime" },
    content: { text: MARKER },
    prevEventHash: "0".repeat(64),
    eventHash: "1".repeat(64)
  };
}

function expectNoSecretInArgv(call: PsqlCall): void {
  const argv = call.argv.join(" ");
  expect(argv).not.toContain(PASSWORD);
  expect(argv).not.toContain(encodeURIComponent(PASSWORD));
  expect(argv).not.toContain(MARKER);
}

describe("Postgres memory event store — the default psql bridge", () => {
  it("sends SQL on stdin and the password through PGPASSWORD, never in argv", () => {
    const store = createMemoryPostgresEventStore({ connectionString: URL_CONNECTION, psqlCommand: psql });
    store.append(event());
    store.load(false);

    const recorded = calls();
    expect(recorded.length).toBe(3); // setup DDL, INSERT, SELECT
    for (const call of recorded) {
      expectNoSecretInArgv(call);
      expect(call.argv).toContain(URL_WITHOUT_PASSWORD);
      expect(call.pgpassword).toBe(PASSWORD);
    }
    expect(recorded[0]!.stdin).toContain("CREATE TABLE IF NOT EXISTS");
    const insert = recorded.find((call) => call.stdin.includes("INSERT INTO"));
    expect(insert?.stdin).toContain(MARKER);
    expect(recorded[2]!.stdin).toMatch(/^\s*SELECT payload_json::text/);
  });

  it("lifts a quoted password out of a keyword/value connection string", () => {
    const store = createMemoryPostgresEventStore({
      connectionString: `host=db.internal user=omega password='${PASSWORD.replace(/'/g, "\\'")}' dbname=memdb`,
      psqlCommand: psql
    });
    store.load(false);
    for (const call of calls()) {
      expectNoSecretInArgv(call);
      expect(call.argv).toContain("host=db.internal user=omega dbname=memdb");
      expect(call.pgpassword).toBe(PASSWORD);
    }
  });

  it("lifts a password given as a URI query parameter", () => {
    const store = createMemoryPostgresEventStore({
      connectionString: `postgres://db.internal/memdb?password=${encodeURIComponent(PASSWORD)}&sslmode=require`,
      psqlCommand: psql
    });
    store.load(false);
    for (const call of calls()) {
      expectNoSecretInArgv(call);
      expect(call.argv).toContain("postgres://db.internal/memdb?sslmode=require");
      expect(call.pgpassword).toBe(PASSWORD);
    }
  });

  it("keeps the password and the payload out of the error a failed statement throws", () => {
    const failing = join(dir, "psql-fail");
    writeFileSync(failing, '#!/usr/bin/env node\nprocess.stderr.write("ERROR:  boom\\n");\nprocess.exit(3);\n');
    chmodSync(failing, 0o755);
    let message = "";
    try {
      createMemoryPostgresEventStore({ connectionString: URL_CONNECTION, psqlCommand: failing });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("Postgres memory event store query failed");
    expect(message).toContain("boom");
    expect(message).not.toContain(PASSWORD);
    expect(message).not.toContain(encodeURIComponent(PASSWORD));
    expect(message).not.toContain("CREATE TABLE");
  });

  it("leaves a password-free connection string and the ambient environment untouched", () => {
    const store = createMemoryPostgresEventStore({ connectionString: URL_WITHOUT_PASSWORD, psqlCommand: psql });
    store.load(false);
    for (const call of calls()) {
      expect(call.argv).toContain(URL_WITHOUT_PASSWORD);
      expect(call.pgpassword).toBe(process.env.PGPASSWORD ?? null);
    }
  });

  it("fails closed without spawning psql when a postgres URI with password has malformed percent-encoding", () => {
    const rawSecret = "bad%ZZsecret42";
    for (const badUri of [
      `postgres://omega:${rawSecret}@db.internal:5432/memdb`,
      `postgresql://db.internal:5432/memdb?password=${rawSecret}`,
      `host=db.internal password='${rawSecret}`
    ]) {
      let thrown: unknown;
      try {
        createMemoryPostgresEventStore({ connectionString: badUri, psqlCommand: psql });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).not.toContain(rawSecret);
    }
    expect(calls()).toEqual([]);
  });

  it("strips passwords containing unencoded @ in userinfo without leaking onto argv", () => {
    const store = createMemoryPostgresEventStore({
      connectionString: "postgres://omega:p@ssword@db.internal:5432/memdb",
      psqlCommand: psql
    });
    store.load(false);
    for (const call of calls()) {
      expect(call.argv.join(" ")).not.toContain("p@ssword");
      expect(call.argv.join(" ")).not.toContain("ssword");
      expect(call.argv).toContain("postgres://omega@db.internal:5432/memdb");
      expect(call.pgpassword).toBe("p@ssword");
    }
  });
});

describe("pgvector psql bridge", () => {
  it("passes the password through PGPASSWORD, not as the positional connection string", async () => {
    const bridge = createPsqlBridge({ connectionString: URL_CONNECTION, command: psql });
    await bridge.query("SELECT :payload::jsonb", { note: MARKER });
    const [call] = calls();
    expect(call).toBeDefined();
    expectNoSecretInArgv(call!);
    expect(call!.argv).toContain(URL_WITHOUT_PASSWORD);
    expect(call!.pgpassword).toBe(PASSWORD);
    expect(call!.stdin).toContain(MARKER);
  });

  it("passes the connection string verbatim behind a commandArgs wrapper, which may not forward the environment", async () => {
    const bridge = createPsqlBridge({ connectionString: URL_CONNECTION, command: psql, commandArgs: ["exec", "-i", "pg"] });
    await bridge.query("SELECT 1;");
    const [call] = calls();
    expect(call!.argv.slice(0, 3)).toEqual(["exec", "-i", "pg"]);
    expect(call!.argv).toContain(URL_CONNECTION);
    expect(call!.pgpassword).toBe(process.env.PGPASSWORD ?? null);
  });
});
