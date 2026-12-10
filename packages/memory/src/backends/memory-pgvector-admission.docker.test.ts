import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { createPsqlBridge, type PgVectorQueryClient } from "./memory-pgvector-client.js";
import { PgVectorMemoryStore } from "./memory-pgvector.js";
import { PGVECTOR_OPEN_TRANSACTION_CHECK } from "./memory-pgvector-scan.js";
import type { MemoryEmbedder } from "../embedding.js";

/**
 * L08-13 step 1 / L08-M4 of the 2026-10-22 framework audit, on a REAL server: one table holds 200
 * globex rows and 2 acme rows, and acme searches it. At e32fc3759 the search's one record read had no
 * `WHERE` and the server returned all 202 rows (54,389 bytes) for 2 hits. Now only the caller's scope
 * and tenant rows may cross the wire, and in `ann` mode only candidates chosen in SQL: at most
 * `annLimit` nearest by the HNSW column and `annLimit` sharing the most terms, whatever the tenant's
 * own row count.
 *
 * Reachability-gated like `memory-pgvector.docker.test.ts` (same server and transport):
 *
 *   docker run -d --name omega-integrations-pgvector -e POSTGRES_PASSWORD=omega \
 *     -e POSTGRES_DB=omega_memory -p 55433:5432 pgvector/pgvector:pg16
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-pgvector-admission.docker.test.ts
 */

const execFileAsync = promisify(execFile);

const PSQL_ARGV = (process.env.OMEGA_TEST_PGVECTOR_PSQL ?? "docker exec -i omega-integrations-pgvector psql -U postgres -d omega_memory").split(/\s+/);
const PSQL_COMMAND = PSQL_ARGV[0]!;
const PSQL_ARGS = PSQL_ARGV.slice(1);

async function sql(statement: string): Promise<string> {
  const { stdout } = await execFileAsync(
    PSQL_COMMAND,
    [...PSQL_ARGS, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", statement],
    { maxBuffer: 64 * 1024 * 1024, timeout: 15_000 }
  );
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

interface Observed {
  readonly sql: string;
  readonly rows: number;
  readonly bytes: number;
}

/** The open-transaction check an ann-mode read sends first on a client you pass, as `observingClient` logs it. */
const CHECK = PGVECTOR_OPEN_TRANSACTION_CHECK.replace(/\s+/g, " ").trim();
/** The statements a search sent after that check. */
const readsOf = (observed: readonly Observed[]) => observed.filter((entry) => entry.sql !== CHECK);

/** The real bridge, plus a log of every statement's row count and byte size while `capture` is on. */
function observingClient(): PgVectorQueryClient & { observed: Observed[]; capture: boolean } {
  const inner = createPsqlBridge({ command: PSQL_COMMAND, commandArgs: PSQL_ARGS, timeoutMs: 120_000 });
  const client = {
    observed: [] as Observed[],
    capture: false,
    async query(statement: string, payload?: unknown): Promise<unknown> {
      const out = await inner.query(statement, payload);
      if (client.capture) {
        client.observed.push({
          sql: statement.replace(/\s+/g, " ").trim(),
          rows: Array.isArray(out) ? out.length : 0,
          bytes: JSON.stringify(out ?? null).length
        });
      }
      return out;
    },
    close: () => inner.close?.()
  };
  return client;
}

async function seededStore(prefix: string, extra: Partial<Parameters<typeof PgVectorMemoryStore.open>[0]> = {}) {
  await sql(`DROP TABLE IF EXISTS ${prefix}_records, ${prefix}_vectors CASCADE;`);
  const client = observingClient();
  const store = await PgVectorMemoryStore.open({ client, embedder: null, tablePrefix: prefix, ...extra });
  for (let i = 0; i < 200; i += 1) {
    await store.put({ scope: "workspace", orgId: "globex", workspaceId: "globex", content: `globex note ${i} about refunds and invoices`, tags: [], importance: 0.5 });
  }
  for (let i = 0; i < 2; i += 1) {
    await store.put({ scope: "workspace", orgId: "acme", workspaceId: "acme", content: `acme note ${i} about refunds`, tags: [], importance: 0.5 });
  }
  return { client, store };
}

const ACME_QUERY = { text: "refunds", scopes: ["workspace" as const], orgId: "acme", workspaceId: "acme", limit: 5 };
const ACME = { scope: "workspace" as const, orgId: "acme", workspaceId: "acme" };
const GLOBEX = { scope: "workspace" as const, orgId: "globex", workspaceId: "globex" };
const ANN_QUERY = { text: "where is the zebra crossing policy", scopes: ["workspace" as const], orgId: "acme", workspaceId: "acme", limit: 5 };

/**
 * A 4-wide embedder with one direction that matters: the query and any text naming a lighthouse point
 * along the first axis, everything else lies in the other three, so the lighthouse records are the
 * nearest and every other record is equally far.
 */
function directedEmbedder(): MemoryEmbedder {
  return {
    id: "directed-v1",
    embed(text: string): number[] {
      if (text === ANN_QUERY.text || text.includes("lighthouse")) {
        return [1, 0, 0, 0];
      }
      let h = 0;
      for (const char of text) h = (h * 31 + char.charCodeAt(0)) % 9973;
      const v = [0, 1 + (h % 7), 1 + (h % 5), 1 + (h % 3)];
      const norm = Math.hypot(...v);
      return v.map((x) => x / norm);
    }
  };
}

describe.skipIf(!live)("PgVectorMemoryStore search admission (real server)", () => {
  it("an acme search over 2 acme and 200 globex rows receives only the 2 acme rows", async () => {
    const prefix = `admission_${process.pid}_rows`;
    const { client, store } = await seededStore(prefix);
    try {
      client.capture = true;
      const hits = await store.search(ACME_QUERY);
      client.capture = false;
      expect(hits.map((hit) => hit.record.content).sort()).toEqual(["acme note 0 about refunds", "acme note 1 about refunds"]);
      const reads = client.observed.filter((entry) => entry.sql.includes("json_agg(record ORDER BY seq)"));
      expect(reads).toHaveLength(1);
      expect(reads[0]!.rows).toBe(2);
      expect(JSON.stringify(client.observed)).not.toContain("globex");
      expect(reads[0]!.bytes).toBeLessThan(2_000);
    } finally {
      await sql(`DROP TABLE IF EXISTS ${prefix}_records, ${prefix}_vectors CASCADE;`);
      await store.close();
    }
  }, 240_000);

  it("in ann mode a search reads at most 2 * annLimit of the tenant's 300 indexed rows, and still finds both kinds of match", async () => {
    const prefix = `admission_${process.pid}_ann`;
    await sql(`DROP TABLE IF EXISTS ${prefix}_records, ${prefix}_vectors CASCADE;`);
    const client = observingClient();
    const store = await PgVectorMemoryStore.open({
      client,
      tablePrefix: prefix,
      embedder: directedEmbedder(),
      vectorDimensions: 4,
      retrievalMode: "ann",
      annLimit: 4
    });
    try {
      for (let i = 0; i < 200; i += 1) {
        await store.put({ ...GLOBEX, content: `globex lighthouse zebra crossing policy ${i}`, tags: [], importance: 0.5 });
      }
      await store.put({ ...ACME, content: "acme lighthouse note", tags: [], importance: 0.5 });
      await store.put({ ...ACME, content: "acme zebra crossing policy for staff", tags: [], importance: 0.5 });
      for (let i = 0; i < 298; i += 1) {
        await store.put({ ...ACME, content: `acme filler ${i} about shipping and returns`, tags: [], importance: 0.5 });
      }
      expect(await store.indexVectors()).toBe(500);
      expect(await sql(`SELECT count(*) FROM ${prefix}_records WHERE terms IS NULL;`)).toBe("0");

      client.capture = true;
      const hits = await store.search(ANN_QUERY);
      client.capture = false;

      expect(client.observed[0]?.sql).toBe(CHECK);
      expect(readsOf(client.observed)).toHaveLength(1);
      expect(readsOf(client.observed)[0]!.rows).toBeLessThanOrEqual(8);
      expect(JSON.stringify(client.observed)).not.toContain("globex");
      // The nearest record shares no word with the query; the keyword record is not nearer than the filler.
      expect(hits.map((hit) => hit.record.content)).toEqual(
        expect.arrayContaining(["acme lighthouse note", "acme zebra crossing policy for staff"])
      );
    } finally {
      await sql(`DROP TABLE IF EXISTS ${prefix}_records, ${prefix}_vectors CASCADE;`);
      await store.close();
    }
  }, 240_000);

  it("in ann mode with annLimit at or above the tenant's row count, a search returns what exact mode returns", async () => {
    const prefix = `admission_${process.pid}_parity`;
    await sql(`DROP TABLE IF EXISTS ${prefix}_records, ${prefix}_vectors CASCADE;`);
    const shared = { tablePrefix: prefix, embedder: directedEmbedder(), vectorDimensions: 4, lexical: true, graph: true } as const;
    const ann = await PgVectorMemoryStore.open({ client: observingClient(), ...shared, retrievalMode: "ann", annLimit: 64 });
    const exact = await PgVectorMemoryStore.open({ client: observingClient(), ...shared });
    try {
      const notes = [
        "acme lighthouse note",
        "acme zebra crossing policy for staff",
        "Marisol owns the zebra crossing rota",
        "the rota moved to Tuesday",
        ...Array.from({ length: 26 }, (_, i) => `acme filler ${i} about shipping and returns`)
      ];
      for (const content of notes) {
        await ann.put({ ...ACME, content, tags: [], importance: 0.5 });
      }
      await ann.indexVectors();

      const pinned = { ...ANN_QUERY, now: "2030-01-01T00:00:00.000Z" };
      const exactHits = await exact.search(pinned);
      expect(exactHits.length).toBeGreaterThan(1);
      expect(await ann.search(pinned)).toEqual(exactHits);
    } finally {
      await sql(`DROP TABLE IF EXISTS ${prefix}_records, ${prefix}_vectors CASCADE;`);
      await ann.close();
      await exact.close();
    }
  }, 240_000);

  it("in ann mode a row stored after the last indexVectors is read until it is indexed", async () => {
    const prefix = `admission_${process.pid}_fresh`;
    await sql(`DROP TABLE IF EXISTS ${prefix}_records, ${prefix}_vectors CASCADE;`);
    const client = observingClient();
    const store = await PgVectorMemoryStore.open({
      client,
      tablePrefix: prefix,
      embedder: directedEmbedder(),
      vectorDimensions: 4,
      retrievalMode: "ann",
      annLimit: 1
    });
    try {
      for (let i = 0; i < 20; i += 1) {
        await store.put({ ...ACME, content: `acme filler ${i} about shipping and returns`, tags: [], importance: 0.5 });
      }
      await store.indexVectors();
      await store.put({ ...ACME, content: "acme zebra crossing memo, written after the index", tags: [], importance: 0.5 });

      client.capture = true;
      const hits = await store.search(ANN_QUERY);
      client.capture = false;

      expect(hits.map((hit) => hit.record.content)).toContain("acme zebra crossing memo, written after the index");
      expect(client.observed[0]?.sql).toBe(CHECK);
      expect(readsOf(client.observed)[0]!.rows).toBeLessThanOrEqual(2);
    } finally {
      await sql(`DROP TABLE IF EXISTS ${prefix}_records, ${prefix}_vectors CASCADE;`);
      await store.close();
    }
  }, 240_000);
});

describe.skipIf(live)("PgVectorMemoryStore search admission (server absent)", () => {
  it.skip(`skipped honestly: no PostgreSQL answered \`${PSQL_ARGV.join(" ")}\` — start one with the docker line in this file's header`, () => {
    /* The named skip IS the honest report. */
  });
});
