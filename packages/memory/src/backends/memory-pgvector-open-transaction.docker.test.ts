import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { bindPayload, createPsqlBridge, parsePsqlJson, type PgVectorQueryClient } from "./memory-pgvector-client.js";
import { PgVectorMemoryStore } from "./memory-pgvector.js";
import type { MemoryEmbedder } from "../embedding.js";

/**
 * An `ann`-mode read refuses a caller's open transaction, on a REAL pgvector server.
 *
 * The read runs its own `BEGIN; SET LOCAL ...; SELECT ...; COMMIT;`. At c321bea44, on one reused session (one
 * `pg.Client`), the read's `COMMIT` committed the caller's uncommitted insert; after a read that failed, the store's
 * `ROLLBACK;` ended the caller's transaction, so the caller's next insert committed on its own and its `ROLLBACK`
 * undid nothing (the repair check's B and B' probes, on 0.8.7 and 0.7.4). Now the store checks the session first and
 * refuses the read before its `BEGIN`: the caller's transaction stays open, and its inserts roll back when it rolls
 * back. A client that runs each query in a new session (the psql bridge, a pool) is unaffected. Run it against both
 * kinds of server, as `memory-pgvector-scan.docker.test.ts` says:
 *
 *   docker run -d --name omega-integrations-pgvector -e POSTGRES_PASSWORD=omega \
 *     -e POSTGRES_DB=omega_memory -p 55433:5432 pgvector/pgvector:pg16
 *   docker run -d --name omega-pgvector-07 -e POSTGRES_PASSWORD=omega \
 *     -e POSTGRES_DB=omega_memory -p 55434:5432 pgvector/pgvector:0.7.4-pg16
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-pgvector-open-transaction.docker.test.ts
 *   OMEGA_TEST_PGVECTOR_PSQL="docker exec -i omega-pgvector-07 psql -U postgres -d omega_memory" \
 *     pnpm --filter @omega/memory exec vitest run src/backends/memory-pgvector-open-transaction.docker.test.ts
 */

const execFileAsync = promisify(execFile);

const PSQL_ARGV = (process.env.OMEGA_TEST_PGVECTOR_PSQL ?? "docker exec -i omega-integrations-pgvector psql -U postgres -d omega_memory").split(/\s+/);
const PSQL_COMMAND = PSQL_ARGV[0]!;
const PSQL_ARGS = PSQL_ARGV.slice(1);

/** One statement through its own `psql -c` session: another connection than the caller's. */
async function sql(statement: string): Promise<string> {
  const { stdout } = await execFileAsync(PSQL_COMMAND, [...PSQL_ARGS, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", statement], { timeout: 120_000 });
  return stdout.trim();
}

async function reachable(): Promise<boolean> {
  try {
    return (await sql("SELECT 1;")) === "1";
  } catch {
    return false;
  }
}
const live = await reachable();
if (live) await sql("CREATE EXTENSION IF NOT EXISTS vector;");
const version = live ? await sql("SELECT extversion FROM pg_extension WHERE extname = 'vector';") : "";

const QUERY_TEXT = "open transaction query";
const embedder: MemoryEmbedder = { id: "txn-v1", embed: (text: string) => (text === QUERY_TEXT ? [1, 0, 0, 0] : [0, 0, 0, 1]) };
const QUERY = { text: QUERY_TEXT, scopes: ["workspace" as const], orgId: "acme", workspaceId: "acme", limit: 3 };
const REFUSED = /refused an ann-mode read: the client's session has a transaction open/;

/**
 * ONE `psql` session, as one `pg.Client` is. A scan-wrapped read goes as one simple-query message (psql's `\;`), the
 * way `client.query(text)` sends it; every other text goes as psql sends it. A statement's error rejects its query.
 */
function oneSessionClient(): PgVectorQueryClient & { sent: string[] } {
  const child = spawn(PSQL_COMMAND, [...PSQL_ARGS, "-X", "-q", "-t", "-A"], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  let turn = 0;
  let queue: Promise<unknown> = Promise.resolve();
  const sent: string[] = [];
  const run = async (text: string): Promise<unknown> => {
    turn += 1;
    const marker = `omega_txn_turn_${turn}_done`;
    stdout = "";
    stderr = "";
    child.stdin.write(`${text}\n\\echo ${marker}\n\\warn ${marker}\n`);
    const deadline = Date.now() + 120_000;
    while (!(stdout.includes(marker) && stderr.includes(marker))) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`the psql session ended or timed out: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const errors = stderr.slice(0, stderr.indexOf(marker)).split("\n").filter((line) => line.includes("ERROR:"));
    if (errors.length > 0) throw new Error(errors.join("\n"));
    return parsePsqlJson(stdout.slice(0, stdout.indexOf(marker)));
  };
  return {
    sent,
    query(statement: string, payload?: unknown): Promise<unknown> {
      const bound = bindPayload(statement, payload);
      sent.push(bound);
      const text = bound.startsWith("BEGIN;") ? bound.trimEnd().replace(/;\n/g, "\\;\n") : bound;
      const next = queue.then(() => run(text));
      queue = next.catch(() => undefined);
      return next;
    },
    close: () => {
      if (child.exitCode === null) child.stdin.end();
    }
  };
}

async function openStore(prefix: string, client: PgVectorQueryClient) {
  await sql(`DROP TABLE IF EXISTS ${prefix}_records, ${prefix}_vectors, ${prefix}_vectors_gone, ${prefix}_caller CASCADE;`);
  const store = await PgVectorMemoryStore.open({ client, tablePrefix: prefix, embedder, vectorDimensions: 4, retrievalMode: "ann" });
  await sql(`CREATE TABLE ${prefix}_caller (x int);`);
  return store;
}

async function cleanup(prefix: string): Promise<void> {
  await sql(`DROP TABLE IF EXISTS ${prefix}_records, ${prefix}_vectors, ${prefix}_vectors_gone, ${prefix}_caller CASCADE;`);
}

/** The caller's rows, as another connection sees them: committed ones only. */
const committedRows = (prefix: string) => sql(`SELECT coalesce(string_agg(x::text, ',' ORDER BY x), '') FROM ${prefix}_caller;`);

/** `[a transaction id is assigned, a transaction block is open]` for the caller's session. */
const sessionState = (session: PgVectorQueryClient) =>
  session.query("SELECT json_build_array(txid_current_if_assigned() IS NOT NULL, now() <> statement_timestamp()) AS out;");

describe.skipIf(!live)(`an ann-mode read and a caller's open transaction (real server, pgvector ${version})`, () => {
  it("a caller with an uncommitted insert gets the refusal; the insert stays uncommitted and rolls back with the caller", async () => {
    const prefix = `txn_${process.pid}_insert`;
    const session = oneSessionClient();
    const store = await openStore(prefix, session);
    try {
      await session.query("BEGIN;");
      await session.query(`INSERT INTO ${prefix}_caller VALUES (1);`);
      const before = session.sent.length;
      await expect(store.search(QUERY)).rejects.toThrow(REFUSED);
      // Only the check went through the caller's session: no BEGIN, COMMIT or ROLLBACK.
      expect(session.sent.slice(before).some((text) => /^(?:BEGIN|COMMIT|ROLLBACK)\b/m.test(text))).toBe(false);
      expect(await committedRows(prefix)).toBe("");
      expect(await sessionState(session)).toEqual([true, true]);
      await session.query("ROLLBACK;");
      expect(await committedRows(prefix)).toBe("");
    } finally {
      await cleanup(prefix);
      await store.close();
    }
  }, 120_000);

  it("a read that would fail is refused first: the caller's transaction stays open and its later insert rolls back with it", async () => {
    const prefix = `txn_${process.pid}_failing`;
    const session = oneSessionClient();
    const store = await openStore(prefix, session);
    try {
      // At c321bea44 the read fails after BEGIN (its vectors table is gone), the store's ROLLBACK ends the caller's
      // transaction, insert 3 commits on its own and the caller's ROLLBACK undoes nothing: the table holds "3".
      await sql(`ALTER TABLE ${prefix}_vectors RENAME TO ${prefix}_vectors_gone;`);
      await session.query("BEGIN;");
      await session.query(`INSERT INTO ${prefix}_caller VALUES (2);`);
      await expect(store.search(QUERY)).rejects.toThrow(REFUSED);
      await session.query(`INSERT INTO ${prefix}_caller VALUES (3);`);
      expect(await sessionState(session)).toEqual([true, true]);
      await session.query("ROLLBACK;");
      expect(await committedRows(prefix)).toBe("");
    } finally {
      await cleanup(prefix);
      await store.close();
    }
  }, 120_000);

  it("a transaction block that has only read so far is refused too: the caller's next insert stays inside it", async () => {
    const prefix = `txn_${process.pid}_readonly`;
    const session = oneSessionClient();
    const store = await openStore(prefix, session);
    try {
      await session.query("BEGIN;");
      await session.query("SELECT json_build_array(1) AS out;");
      await expect(store.search(QUERY)).rejects.toThrow(REFUSED);
      await session.query(`INSERT INTO ${prefix}_caller VALUES (4);`);
      await session.query("ROLLBACK;");
      expect(await committedRows(prefix)).toBe("");
    } finally {
      await cleanup(prefix);
      await store.close();
    }
  }, 120_000);

  it("a session with no transaction open reads as before, and is left outside any transaction", async () => {
    const prefix = `txn_${process.pid}_idle`;
    const session = oneSessionClient();
    const store = await openStore(prefix, session);
    try {
      await expect(store.search(QUERY)).resolves.toEqual([]);
      expect(await sessionState(session)).toEqual([false, false]);
    } finally {
      await cleanup(prefix);
      await store.close();
    }
  }, 120_000);

  it("a client that runs each query in a new session (the psql bridge, as a pool hands out connections) is unaffected", async () => {
    const prefix = `txn_${process.pid}_pool`;
    const store = await openStore(prefix, createPsqlBridge({ command: PSQL_COMMAND, commandArgs: PSQL_ARGS }));
    try {
      await expect(store.search(QUERY)).resolves.toEqual([]);
    } finally {
      await cleanup(prefix);
      await store.close();
    }
  }, 120_000);
});

describe.skipIf(live)("an ann-mode read and a caller's open transaction (server absent)", () => {
  it.skip(`skipped honestly: no PostgreSQL answered \`${PSQL_ARGV.join(" ")}\`; start one with the docker lines in this file's header`, () => {
    /* The named skip IS the honest report. */
  });
});
