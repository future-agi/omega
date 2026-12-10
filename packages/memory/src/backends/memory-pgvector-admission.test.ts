import { describe, expect, it } from "vitest";

import { bindPayload, type PgVectorQueryClient } from "./memory-pgvector-client.js";
import { PgVectorMemoryStore } from "./memory-pgvector.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/**
 * What a pgvector `search` asks the database for (L08-13 step 1, L08-M4 of the 2026-10-22 audit).
 *
 * At e32fc3759 every search sent `SELECT json_agg(record ...) FROM <prefix>_records` with no `WHERE`:
 * on a real server one acme search over 2 acme and 200 globex rows received all 202 rows. These cases
 * pin the statement a search sends, in `exact` mode (every admitted row) and in `ann` mode (candidates
 * chosen in SQL); `memory-pgvector-admission.docker.test.ts` measures the rows and bytes a real server
 * returns for them.
 */

function recordingClient(answers: Record<string, unknown> = {}): PgVectorQueryClient & { statements: string[] } {
  const statements: string[] = [];
  return {
    statements,
    async query(sql: string, payload?: unknown): Promise<unknown> {
      const bound = bindPayload(sql, payload);
      statements.push(bound);
      for (const [needle, value] of Object.entries(answers)) {
        if (bound.includes(needle)) {
          return value;
        }
      }
      return undefined;
    }
  };
}

const ACME_QUERY = { text: "refunds", scopes: ["workspace" as const], orgId: "acme", workspaceId: "acme", limit: 5 };

function recordReads(statements: readonly string[]): string[] {
  return statements.filter((statement) => statement.includes("json_agg(record ORDER BY seq)"));
}

describe("PgVectorMemoryStore.search: what leaves the database", () => {
  it("never reads the whole records table", async () => {
    const client = recordingClient();
    const store = await PgVectorMemoryStore.open({ client, embedder: null });
    await store.search(ACME_QUERY);
    const reads = recordReads(client.statements);
    expect(reads).toHaveLength(1);
    expect(reads[0]).toContain("WHERE r.scope IN");
  });

  it("binds the query's scopes and tenant ids into the one read it sends", async () => {
    const client = recordingClient();
    const store = await PgVectorMemoryStore.open({ client, embedder: null });
    await store.search({ ...ACME_QUERY, kinds: ["semantic"] });
    const [read] = recordReads(client.statements);
    expect(read).toContain('{"scopes":["workspace"],"orgId":"acme","workspaceId":"acme","kinds":["semantic"]}');
    expect(read).toContain("WHEN 'workspace' THEN r.record->>'workspaceId' = p.q->>'workspaceId'");
  });

  it("refuses an invalid query before any SQL is sent", async () => {
    const client = recordingClient();
    const store = await PgVectorMemoryStore.open({ client, embedder: null });
    const before = client.statements.length;
    await expect(store.search({ text: "x", scopes: "workspace" as never })).rejects.toThrow("scopes");
    expect(client.statements.length).toBe(before);
  });

  it("in ann mode one statement reads the candidates: annLimit nearest by the HNSW column and annLimit by shared terms", async () => {
    // The candidate read always selects a JSON array; it runs in its own transaction with the scan settings.
    // The client's session has no transaction open, as the check before the read asks.
    const client = recordingClient({ "txid_current_if_assigned()": { xid: null, inBlock: false }, "WITH p AS": [] });
    const store = await PgVectorMemoryStore.open({
      client,
      embedder: createForgeEmbedder(16),
      vectorDimensions: 16,
      retrievalMode: "ann",
      annLimit: 7
    });
    const before = client.statements.length;
    await store.search(ACME_QUERY);
    const sent = client.statements.slice(before);
    expect(sent).toHaveLength(2);
    const [, read] = sent;
    expect(recordReads(sent)).toEqual([]);
    expect(read).toContain("WHERE r.scope IN");
    expect(read).toMatch(/ORDER BY approx <=> '\[[^\]]+\]'::vector\s+LIMIT 7/);
    expect(read).toMatch(/a\.terms && [\s\S]+LIMIT 7/);
    expect(read).toContain('"terms":["refunds"]');
  });
});
