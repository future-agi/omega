import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { bindPayload, type PgVectorQueryClient } from "./memory-pgvector-client.js";
import { PgVectorMemoryStore } from "./memory-pgvector.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/**
 * An `ann`-mode read refuses a client whose session has a transaction open (lead ruling 193 (5), data integrity).
 *
 * The read runs its own `BEGIN; SET LOCAL ...; SELECT ...; COMMIT;`. At c321bea44, on a client that reused a session
 * the caller had opened a transaction on, the read's `COMMIT` committed the caller's uncommitted insert, and after a
 * read that failed, the store's `ROLLBACK;` ended the caller's transaction, so the caller's later statements ran
 * outside it and committed one by one (measured on pgvector 0.8.7 and 0.7.4: the repair check's B and B' probes). Now
 * the store sends a check first and refuses the read when the session has a transaction open, before its `BEGIN`:
 * nothing more is sent, so the caller's transaction stays open and its insert rolls back only when the caller rolls
 * back. `memory-pgvector-open-transaction.docker.test.ts` runs the same on real 0.8.7 and 0.7.4 servers.
 */

const QUERY = { text: "refund policy", scopes: ["workspace" as const], orgId: "acme", workspaceId: "acme", limit: 5 };
const isCheck = (sql: string) => sql.includes("txid_current_if_assigned()");

/**
 * A stand-in for one reused session: it answers the check with `session` (what PostgreSQL reports for the caller's
 * transaction), wrapped reads with `read`, and records every statement sent after the store opened.
 */
function sessionClient(session: unknown, read: "rows" | "throw" = "rows"): PgVectorQueryClient & { sent: string[]; opened: () => void } {
  let recording = false;
  const sent: string[] = [];
  return {
    sent,
    opened: () => { recording = true; },
    async query(sql: string, payload?: unknown): Promise<unknown> {
      const bound = bindPayload(sql, payload);
      if (recording) sent.push(bound);
      if (isCheck(bound)) return session;
      if (bound.includes("FROM pg_extension")) return ["0.8.1"];
      if (bound.startsWith("BEGIN;")) {
        if (read === "throw") throw new Error('relation "omega_memory_vectors" does not exist');
        return [];
      }
      return undefined;
    }
  };
}

async function annStore(client: PgVectorQueryClient & { opened: () => void }, extra: Record<string, unknown> = {}) {
  const store = await PgVectorMemoryStore.open({ client, embedder: createForgeEmbedder(16), vectorDimensions: 16, retrievalMode: "ann", ...extra });
  client.opened();
  return store;
}

const REFUSED = /refused an ann-mode read: the client's session has a transaction open/;

describe("an ann-mode read on a session with a transaction open is refused before its BEGIN", () => {
  it("a session holding an uncommitted write (txid_current_if_assigned() is set): refused, and nothing is sent after the check", async () => {
    const client = sessionClient({ xid: "7311", inBlock: true });
    const store = await annStore(client);
    await expect(store.search(QUERY)).rejects.toThrow(REFUSED);
    expect(client.sent).toHaveLength(1);
    expect(isCheck(client.sent[0]!)).toBe(true);
  });

  it("a transaction block that has only read so far is refused too: the read's COMMIT would end it", async () => {
    const client = sessionClient({ xid: null, inBlock: true });
    const store = await annStore(client);
    await expect(store.search(QUERY)).rejects.toThrow(REFUSED);
    expect(client.sent.filter((sql) => !isCheck(sql))).toEqual([]);
  });

  it("a read that would fail is refused before it: no ROLLBACK reaches the caller's transaction (the ROLLBACK-then-autocommit path)", async () => {
    const client = sessionClient({ xid: "7311", inBlock: true }, "throw");
    const store = await annStore(client);
    await expect(store.search(QUERY)).rejects.toThrow(REFUSED);
    expect(client.sent.some((sql) => sql.startsWith("BEGIN;") || sql === "ROLLBACK;" || sql.includes("COMMIT;"))).toBe(false);
  });

  it("vectorSearch over more than annMaxScanTuples ids is refused the same way", async () => {
    const client = sessionClient({ xid: "7311", inBlock: true });
    const store = await annStore(client, { annLimit: 3, annMaxScanTuples: 2 });
    await expect(store.vectorSearch({ text: "q", recordIds: ["a", "b", "c"], scopes: ["workspace"] })).rejects.toThrow(REFUSED);
    expect(client.sent.filter((sql) => !isCheck(sql))).toEqual([]);
  });

  it("the refusal names the problem and the fix, and says the caller's transaction is still open", async () => {
    const store = await annStore(sessionClient({ xid: "7311", inBlock: true }));
    const error = await store.search(QUERY).then(() => undefined, (caught: unknown) => caught as Error);
    expect(error?.message).toContain("which would commit your transaction, or end it after a failed read");
    expect(error?.message).toContain("Nothing was sent after this check and your transaction is still open");
    expect(error?.message).toContain("Give the store a pool, or a client with no transaction open");
  });

  it("a client that does not answer the check is refused, with nothing more sent", async () => {
    const client = sessionClient(undefined);
    const store = await annStore(client);
    await expect(store.search(QUERY)).rejects.toThrow(/did not answer the open-transaction check/);
    expect(client.sent.filter((sql) => !isCheck(sql))).toEqual([]);
  });

  it("a session with no transaction open (a pool client): the check, then the wrapped read", async () => {
    const client = sessionClient({ xid: null, inBlock: false });
    const store = await annStore(client);
    await store.search(QUERY);
    expect(client.sent.map((sql) => sql.split("\n")[0])).toEqual([client.sent[0]!.split("\n")[0], "BEGIN;"]);
    expect(isCheck(client.sent[0]!)).toBe(true);
  });

  it("the check reads txid_current_if_assigned() and the transaction and statement times, as two statements sent as one text", async () => {
    // Imported here, not at the top, so the store cases above run (and fail by assertion) on a tree without it.
    const { PGVECTOR_OPEN_TRANSACTION_CHECK } = await import("./memory-pgvector-scan.js");
    expect(PGVECTOR_OPEN_TRANSACTION_CHECK).toBe(
      "SELECT json_build_object('xid', txid_current_if_assigned()::text, 'inBlock', transaction_timestamp() <> statement_timestamp()) AS out;\n" +
        "SELECT NULL::json AS out WHERE false;"
    );
    expect(PGVECTOR_OPEN_TRANSACTION_CHECK).not.toMatch(/\b(?:BEGIN|COMMIT|ROLLBACK|SET)\b/);
  });
});

describe("the store's own psql bridge", () => {
  let dir: string | undefined;
  afterEach(() => {
    vi.unstubAllEnvs();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("runs every query in a new psql session, so its ann reads send no check", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-pgvector-own-bridge-"));
    const log = path.join(dir, "statements.jsonl");
    const psql = path.join(dir, "psql");
    // A stand-in for the psql binary: it logs the text it is sent and prints `[]` for a read.
    writeFileSync(psql, `#!/usr/bin/env node
let sql = "";
process.stdin.on("data", (chunk) => (sql += chunk));
process.stdin.on("end", () => {
  require("node:fs").appendFileSync(process.env.OMEGA_TEST_FAKE_PSQL_LOG, JSON.stringify(sql) + "\\n");
  process.stdout.write(sql.includes("json_agg") ? "[]" : "");
});
`);
    chmodSync(psql, 0o755);
    vi.stubEnv("OMEGA_TEST_FAKE_PSQL_LOG", log);
    const store = await PgVectorMemoryStore.open({ psql: { command: psql }, embedder: createForgeEmbedder(16), vectorDimensions: 16, retrievalMode: "ann" });
    await store.search(QUERY);
    const sent = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string);
    expect(sent.some((sql) => sql.startsWith("BEGIN;"))).toBe(true);
    expect(sent.some(isCheck)).toBe(false);
  }, 30_000);
});
