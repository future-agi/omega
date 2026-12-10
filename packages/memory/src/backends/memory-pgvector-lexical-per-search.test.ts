import { describe, expect, it } from "vitest";

import type { PgVectorQueryClient } from "./memory-pgvector-client.js";
import { PgVectorMemoryStore } from "./memory-pgvector.js";
import type { MemoryRecord } from "../types.js";

/**
 * The pgvector store's BM25 leg on a shared table (verify LOW-2 of R1-memory).
 *
 * A search reads only the caller's rows, and at 61f9fe8bc it handed them to a BM25 index kept for the store's
 * lifetime: every search on a shared table removed the other tenants' postings and the next tenant's search
 * re-added its own (churn on every search), and a row the index already held was never re-read, so a row another
 * process overwrote kept its old text in the index. The index is now built per search from the rows that search
 * read, so the leg ranks exactly what the database holds now.
 */

const AT = "2026-10-23T00:00:00.000Z";
function row(id: string, content: string, workspaceId: string): MemoryRecord {
  return { id, scope: "workspace", workspaceId, content, tags: [], importance: 0.5, createdAt: AT, updatedAt: AT };
}

/** Answers the exact-mode record read from `table`, filtered to the workspace the query binds. */
function tableClient(table: MemoryRecord[]): PgVectorQueryClient {
  return {
    async query(sql: string, payload?: unknown): Promise<unknown> {
      if (!sql.includes("json_agg(record ORDER BY seq)")) return undefined;
      const workspaceId = (payload as { workspaceId?: string } | undefined)?.workspaceId;
      return table.filter((record) => workspaceId === undefined || record.workspaceId === workspaceId);
    }
  };
}

const QUERY = { text: "gamma ray burst", scopes: ["workspace" as const], workspaceId: "acme", limit: 5, now: AT };

describe("PgVectorMemoryStore BM25 leg, per search", () => {
  it("ranks a row another process overwrote by its current content, as a fresh store does", async () => {
    const table = [
      row("x", "alpha beta notes", "acme"),
      row("y", "gamma survey of the delta wing", "acme"),
      row("z", "epsilon log", "acme"),
      row("g", "gamma ray burst catalogue", "globex")
    ];
    const store = await PgVectorMemoryStore.open({ client: tableClient(table), embedder: null, lexical: true });
    await store.search(QUERY);
    // Another process overwrites x in place (`putExact`): same id, new content.
    table[0] = row("x", "gamma ray burst follow-up", "acme");
    const after = await store.search(QUERY);
    const fresh = await (await PgVectorMemoryStore.open({ client: tableClient(table), embedder: null, lexical: true })).search(QUERY);
    expect(after).toEqual(fresh);
    expect(after[0]?.record.id).toBe("x");
  });

  it("another tenant's search does not change this tenant's ranking", async () => {
    const table = [
      row("x", "gamma ray burst follow-up", "acme"),
      row("y", "gamma survey of the delta wing", "acme"),
      row("z", "epsilon log", "acme"),
      row("g", "gamma ray burst catalogue", "globex")
    ];
    const store = await PgVectorMemoryStore.open({ client: tableClient(table), embedder: null, lexical: true });
    const first = await store.search(QUERY);
    await store.search({ ...QUERY, workspaceId: "globex" });
    expect(await store.search(QUERY)).toEqual(first);
  });
});
