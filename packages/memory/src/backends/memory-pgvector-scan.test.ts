import { describe, expect, it } from "vitest";

import { bindPayload, type PgVectorQueryClient } from "./memory-pgvector-client.js";
import { PgVectorMemoryStore } from "./memory-pgvector.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/**
 * The SQL an `ann`-mode search sends for its nearest rows, per pgvector version (R1-memory-b (b), on L08-13).
 *
 * pgvector filters an HNSW scan after it, so at 61f9fe8bc a small tenant on a large shared table could get none
 * of its own nearest rows: the candidate read ran with the server's `hnsw.ef_search` (40) and no iterative scan.
 * Now the read compares every admitted vector when the query admits at most `annMaxScanTuples` rows, and wraps
 * the statement in its own transaction with `SET LOCAL` scan settings: `hnsw.iterative_scan` and
 * `hnsw.max_scan_tuples` on 0.8 or later, `hnsw.ef_search` before 0.8. Never a session-wide `SET`.
 * `memory-pgvector-scan.docker.test.ts` runs the same reads on real 0.8 and 0.7 servers.
 */

/** What a session with no transaction open answers to the check an ann-mode read sends before its `BEGIN`. */
const NO_TRANSACTION = { xid: null, inBlock: false };
const isOpenTransactionCheck = (sql: string) => sql.includes("txid_current_if_assigned()");

function recordingClient(version: string | undefined): PgVectorQueryClient & { statements: string[] } {
  const statements: string[] = [];
  return {
    statements,
    async query(sql: string, payload?: unknown): Promise<unknown> {
      const bound = bindPayload(sql, payload);
      statements.push(bound);
      if (isOpenTransactionCheck(bound)) return NO_TRANSACTION;
      if (bound.includes("FROM pg_extension")) return version === undefined ? [] : [version];
      if (bound.includes("WITH p AS") || bound.includes("FROM omega_memory_vectors")) return [];
      return undefined;
    }
  };
}

const QUERY = { text: "refund policy", scopes: ["workspace" as const], orgId: "acme", workspaceId: "acme", limit: 5 };

async function annRead(version: string | undefined, extra: Record<string, unknown> = {}): Promise<{ read: string; all: string[] }> {
  const client = recordingClient(version);
  const store = await PgVectorMemoryStore.open({
    client,
    embedder: createForgeEmbedder(16),
    vectorDimensions: 16,
    retrievalMode: "ann",
    annLimit: 7,
    ...extra
  });
  const before = client.statements.length;
  await store.search(QUERY);
  const sent = client.statements.slice(before);
  // The open-transaction check, then the read.
  expect(sent).toHaveLength(2);
  expect(isOpenTransactionCheck(sent[0]!)).toBe(true);
  return { read: sent[1]!, all: client.statements };
}

/** Every statement that sets an `hnsw.*` variable, LOCAL or not. */
function hnswSets(sql: string): string[] {
  return sql.split("\n").map((line) => line.trim()).filter((line) => /^SET\b.*\bhnsw\./i.test(line));
}

describe("ann-mode nearest read on pgvector 0.8 or later", () => {
  it("sets hnsw.iterative_scan (relaxed_order: the store re-ranks) and hnsw.max_scan_tuples with SET LOCAL in the read's own transaction", async () => {
    const { read } = await annRead("0.8.1");
    expect(read.startsWith("BEGIN;\n")).toBe(true);
    expect(read.trimEnd().endsWith("COMMIT;")).toBe(true);
    expect(hnswSets(read)).toEqual(["SET LOCAL hnsw.iterative_scan = relaxed_order;", "SET LOCAL hnsw.max_scan_tuples = 20000;"]);
    expect(read).not.toContain("ef_search");
  });

  it("annMaxScanTuples is the scan bound and the full-comparison bound", async () => {
    const { read } = await annRead("0.8.0", { annMaxScanTuples: 5000 });
    expect(hnswSets(read)).toContain("SET LOCAL hnsw.max_scan_tuples = 5000;");
    expect(read).toContain("count(*) <= 5000 AS small FROM (SELECT 1 FROM admitted LIMIT 5001)");
  });
});

describe("ann-mode nearest read before pgvector 0.8", () => {
  it("raises hnsw.ef_search with SET LOCAL and sets no iterative scan", async () => {
    const { read } = await annRead("0.7.4");
    expect(read.startsWith("BEGIN;\n")).toBe(true);
    expect(hnswSets(read)).toEqual(["SET LOCAL hnsw.ef_search = 400;"]);
    expect(read).not.toContain("iterative_scan");
    expect(read).not.toContain("max_scan_tuples");
  });

  it("annEfSearch sets it, and an annLimit above 400 raises the default", async () => {
    expect(hnswSets((await annRead("0.7.4", { annEfSearch: 800 })).read)).toEqual(["SET LOCAL hnsw.ef_search = 800;"]);
    expect(hnswSets((await annRead("0.7.4", { annLimit: 600 })).read)).toEqual(["SET LOCAL hnsw.ef_search = 600;"]);
  });

  // Verify finding LOW-1 (7bdca9351): the docs said an annLimit above annEfSearch raises it; only the default is raised.
  it("an annEfSearch you set is used as given, below annLimit too; the default is raised to annLimit up to 1000", async () => {
    expect(hnswSets((await annRead("0.7.4", { annEfSearch: 100, annLimit: 200 })).read)).toEqual(["SET LOCAL hnsw.ef_search = 100;"]);
    expect(hnswSets((await annRead("0.7.4", { annLimit: 2000 })).read)).toEqual(["SET LOCAL hnsw.ef_search = 1000;"]);
  });

  it("an unknown version is treated as before 0.8", async () => {
    expect(hnswSets((await annRead(undefined)).read)).toEqual(["SET LOCAL hnsw.ef_search = 400;"]);
  });
});

describe("ann-mode nearest read on every version", () => {
  it("compares every admitted vector when the query admits at most annMaxScanTuples rows, and uses the index above that", async () => {
    const { read } = await annRead("0.8.1");
    // The full comparison: an order no index can serve.
    expect(read).toMatch(/JOIN admitted a ON a\.id = v\.id[\s\S]+AND \(SELECT small FROM sized\)[\s\S]+ORDER BY \(v\.approx <=> '\[[^\]]+\]'::vector\) \+ 0\s+LIMIT 7/);
    // The index read, only when the admitted set is larger.
    expect(read).toMatch(/AND NOT \(SELECT small FROM sized\)\s+ORDER BY approx <=> '\[[^\]]+\]'::vector\s+LIMIT 7/);
  });

  it("never sets an hnsw variable for the session", async () => {
    for (const version of ["0.8.1", "0.7.4"]) {
      const { all } = await annRead(version);
      for (const statement of all) {
        for (const set of hnswSets(statement)) expect(set.startsWith("SET LOCAL ")).toBe(true);
      }
    }
  });

  it("exact mode sends no scan settings and reads no version", async () => {
    const client = recordingClient("0.8.1");
    const store = await PgVectorMemoryStore.open({ client, embedder: createForgeEmbedder(16), vectorDimensions: 16 });
    await store.search(QUERY);
    expect(client.statements.join("\n")).not.toMatch(/hnsw\.|BEGIN;|pg_extension/);
  });

  it("vectorSearch compares a small id list in full and wraps a large one in the scan settings", async () => {
    const client = recordingClient("0.8.1");
    const store = await PgVectorMemoryStore.open({
      client,
      embedder: createForgeEmbedder(16),
      vectorDimensions: 16,
      retrievalMode: "ann",
      annLimit: 3,
      annMaxScanTuples: 2
    });
    await store.vectorSearch({ text: "q", recordIds: ["a", "b"], scopes: ["workspace"] });
    const small = client.statements.at(-1)!;
    expect(small).toContain("ORDER BY (approx <=> (");
    expect(small).not.toContain("BEGIN;");
    await store.vectorSearch({ text: "q", recordIds: ["a", "b", "c"], scopes: ["workspace"] });
    const large = client.statements.at(-1)!;
    expect(hnswSets(large)).toEqual(["SET LOCAL hnsw.iterative_scan = relaxed_order;", "SET LOCAL hnsw.max_scan_tuples = 2;"]);
    expect(large).toMatch(/ORDER BY approx <=> \(/);
  });

  it("refuses scan options that are not integers in range, before any SQL is sent", async () => {
    for (const bad of [{ annMaxScanTuples: 0 }, { annMaxScanTuples: 1.5 }, { annEfSearch: 1001 }, { annEfSearch: 0 }]) {
      const client = recordingClient("0.8.1");
      await expect(PgVectorMemoryStore.open({ client, embedder: null, retrievalMode: "ann", vectorDimensions: 4, ...bad })).rejects.toThrow(RangeError);
      expect(client.statements).toEqual([]);
    }
  });

  it("refuses a candidate read the client answers with another statement's result, instead of reading it as empty", async () => {
    const client: PgVectorQueryClient = {
      async query(sql: string) {
        return isOpenTransactionCheck(sql) ? NO_TRANSACTION : sql.includes("FROM pg_extension") ? ["0.8.1"] : undefined;
      }
    };
    const store = await PgVectorMemoryStore.open({ client, embedder: createForgeEmbedder(16), vectorDimensions: 16, retrievalMode: "ann" });
    await expect(store.search(QUERY)).rejects.toThrow(/returned no rows for an ann-mode read/);
  });
});

/**
 * A client whose scan-wrapped reads (the statements that start with `BEGIN;`) fail as `failRead` says, recording every
 * statement it is sent. `failRollback` makes the `ROLLBACK;` fail too.
 */
function failingReadClient(failRead: "throw" | "no-rows", failRollback = false): PgVectorQueryClient & { statements: string[] } {
  const statements: string[] = [];
  return {
    statements,
    async query(sql: string, payload?: unknown): Promise<unknown> {
      const bound = bindPayload(sql, payload);
      statements.push(bound);
      if (isOpenTransactionCheck(bound)) return NO_TRANSACTION;
      if (bound.includes("FROM pg_extension")) return ["0.8.1"];
      if (bound === "ROLLBACK;" && failRollback) throw new Error("connection terminated");
      if (bound.startsWith("BEGIN;")) {
        if (failRead === "throw") throw new Error("canceling statement due to statement timeout");
        return undefined;
      }
      return undefined;
    }
  };
}

// Verify finding HIGH-2 (7bdca9351): a statement that fails inside `BEGIN; ...; COMMIT;` skips the COMMIT, so a client
// that reuses one session (one pg.Client, a pool client released without the error) was left in an aborted
// transaction and every later statement on it failed. The store now sends ROLLBACK through the same client.
describe("a scan-wrapped read that fails is followed by ROLLBACK through the same client", () => {
  async function annStore(client: PgVectorQueryClient, extra: Record<string, unknown> = {}) {
    return PgVectorMemoryStore.open({ client, embedder: createForgeEmbedder(16), vectorDimensions: 16, retrievalMode: "ann", ...extra });
  }

  it("a candidate read that throws: ROLLBACK is the next statement, and the read's error is the one thrown", async () => {
    const client = failingReadClient("throw");
    const store = await annStore(client);
    const before = client.statements.length;
    await expect(store.search(QUERY)).rejects.toThrow("canceling statement due to statement timeout");
    const sent = client.statements.slice(before);
    expect(sent).toHaveLength(3);
    expect(isOpenTransactionCheck(sent[0]!)).toBe(true);
    expect(sent[1]!.startsWith("BEGIN;\n")).toBe(true);
    expect(sent[2]).toBe("ROLLBACK;");
  });

  it("a ROLLBACK that fails too does not hide the read's error", async () => {
    const client = failingReadClient("throw", true);
    const store = await annStore(client);
    await expect(store.search(QUERY)).rejects.toThrow("canceling statement due to statement timeout");
    expect(client.statements.at(-1)).toBe("ROLLBACK;");
  });

  it("a candidate read the client answers with another statement's result: ROLLBACK, then the wrapper's error", async () => {
    const client = failingReadClient("no-rows");
    const store = await annStore(client);
    await expect(store.search(QUERY)).rejects.toThrow(/returned no rows for an ann-mode read/);
    expect(client.statements.at(-1)).toBe("ROLLBACK;");
  });

  it("vectorSearch over more than annMaxScanTuples ids: a read that throws is followed by ROLLBACK", async () => {
    const client = failingReadClient("throw");
    const store = await annStore(client, { annLimit: 3, annMaxScanTuples: 2 });
    const before = client.statements.length;
    await expect(store.vectorSearch({ text: "q", recordIds: ["a", "b", "c"], scopes: ["workspace"] })).rejects.toThrow("statement timeout");
    expect(client.statements.slice(before).slice(1).map((statement) => statement.split("\n")[0])).toEqual(["BEGIN;", "ROLLBACK;"]);
  });

  it("a read that succeeds sends no ROLLBACK, and an unwrapped read that fails sends none either", async () => {
    const { all } = await annRead("0.8.1");
    expect(all).not.toContain("ROLLBACK;");
    // A small id list is compared in full, without the wrapper: there is no transaction to end.
    const statements: string[] = [];
    const client: PgVectorQueryClient = {
      async query(sql: string, payload?: unknown) {
        const bound = bindPayload(sql, payload);
        statements.push(bound);
        if (bound.includes("FROM pg_extension")) return ["0.8.1"];
        if (bound.includes("FROM omega_memory_vectors")) throw new Error("relation does not exist");
        return undefined;
      }
    };
    const store = await annStore(client, { annLimit: 3, annMaxScanTuples: 2 });
    await expect(store.vectorSearch({ text: "q", recordIds: ["a", "b"], scopes: ["workspace"] })).rejects.toThrow("relation does not exist");
    expect(statements).not.toContain("ROLLBACK;");
  });
});

describe("the scan helpers", () => {
  // Imported here, not at the top, so the store cases above run (and fail by assertion) on a tree without them.
  const helpers = () => import("./memory-pgvector-scan.js");

  it("strict_order unless the caller re-sorts what it reads", async () => {
    const { pgVectorScanStatements, withPgVectorScanSettings } = await helpers();
    const settings = { iterative: true, maxScanTuples: 100, efSearch: 400 };
    expect(pgVectorScanStatements(settings, { resorted: false })[0]).toBe("SET LOCAL hnsw.iterative_scan = strict_order;");
    expect(pgVectorScanStatements(settings, { resorted: true })[0]).toBe("SET LOCAL hnsw.iterative_scan = relaxed_order;");
    expect(withPgVectorScanSettings("SELECT 1", settings, { resorted: true })).toBe(
      "BEGIN;\nSET LOCAL hnsw.iterative_scan = relaxed_order;\nSET LOCAL hnsw.max_scan_tuples = 100;\nSELECT 1;\nCOMMIT;"
    );
  });

  it("reads 0.8 and later as iterative-capable, and nothing else", async () => {
    const { parsePgVectorVersion, pgVectorSupportsIterativeScan } = await helpers();
    expect(["0.8.0", "0.8.1", "0.9.0", "1.0.0"].map(pgVectorSupportsIterativeScan)).toEqual([true, true, true, true]);
    expect(["0.7.4", "0.5.1", "", "dev", undefined].map(pgVectorSupportsIterativeScan)).toEqual([false, false, false, false, false]);
    expect(parsePgVectorVersion("0.8")).toEqual([0, 8, 0]);
  });
});
