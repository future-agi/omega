import { describe, expect, it } from "vitest";

import { MySqlMemoryStore } from "./memory-mysql.js";
import { hexLiteral, type MySqlResult } from "./memory-mysql-protocol.js";
import type { MySqlQueryClient } from "./memory-mysql-client.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryRecord } from "../types.js";

/** Composite map keys are JSON arrays, never a separator-joined string. A literal separator can be
 * forged from either half, and a NUL one is the exact defect `memory-elastic.ts` shipped and the
 * hygiene gate caught (`source-nul-byte`); this file wrote five of them before the gate caught these. */
function vectorKey(space: string, rid: string): string {
  return JSON.stringify([space, rid]);
}

/**
 * A recording transport. It answers the store's reads from an in-memory table pair and keeps every
 * statement, so these tests assert the SQL the store EMITS — which is where the hex rule, the upsert
 * spelling and the `ORDER BY seq` contract live. Equivalence itself is measured against a real server
 * by the conformance kit; this suite exists to catch a statement changing shape without a daemon.
 */
function fakeClient(): MySqlQueryClient & { readonly statements: string[]; records: Map<string, { hex: string; seq: number }>; vectors: Map<string, string> } {
  const statements: string[] = [];
  const records = new Map<string, { hex: string; seq: number }>();
  const vectors = new Map<string, string>();
  let nextSeq = 1;
  const toHex = (value: string): string => Buffer.from(value, "utf8").toString("hex").toUpperCase();
  const fromLiteral = (literal: string): string => Buffer.from(literal.slice(2, -1), "hex").toString("utf8");

  return {
    statements,
    records,
    vectors,
    authPath: "caching_sha2_password/fast",
    async query(sql: string): Promise<MySqlResult> {
      statements.push(sql);
      if (sql.startsWith("CREATE TABLE")) {
        return { columns: [], rows: [], affectedRows: 0 };
      }
      if (sql.startsWith("INSERT INTO") && sql.includes("_records")) {
        const [, id, record] = /VALUES \((X'[0-9a-f]*'), (X'[0-9a-f]*')\)/.exec(sql) ?? [];
        const key = fromLiteral(id ?? "X''");
        const existing = records.get(key);
        records.set(key, { hex: toHex(fromLiteral(record ?? "X''")), seq: existing?.seq ?? nextSeq++ });
        return { columns: [], rows: [], affectedRows: 1 };
      }
      if (sql.startsWith("INSERT INTO") && sql.includes("_vectors")) {
        for (const [, space, rid, vec] of sql.matchAll(/\((X'[0-9a-f]*'), (X'[0-9a-f]*'), (X'[0-9a-f]*')\)/g)) {
          vectors.set(vectorKey(fromLiteral(space), fromLiteral(rid)), fromLiteral(vec));
        }
        return { columns: [], rows: [], affectedRows: 1 };
      }
      if (sql.startsWith("SELECT HEX(`record`)")) {
        const ordered = [...records.values()].sort((a, b) => a.seq - b.seq);
        return { columns: ["HEX(`record`)"], rows: ordered.map((row) => [Buffer.from(row.hex, "utf8")]), affectedRows: 0 };
      }
      if (sql.startsWith("SELECT HEX(`rid`) FROM")) {
        const space = fromLiteral(/`space` = (X'[0-9a-f]*')/.exec(sql)?.[1] ?? "X''");
        const rows = [...vectors.keys()]
          .map((key) => JSON.parse(key) as [string, string])
          .filter(([keySpace]) => keySpace === space)
          .map(([, rid]) => [Buffer.from(toHex(rid), "utf8")]);
        return { columns: ["HEX(`rid`)"], rows, affectedRows: 0 };
      }
      if (sql.startsWith("SELECT HEX(`rid`), HEX(`vec`)")) {
        const space = fromLiteral(/`space` = (X'[0-9a-f]*')/.exec(sql)?.[1] ?? "X''");
        const wanted = new Set([...sql.matchAll(/X'[0-9a-f]*'/g)].map((match) => fromLiteral(match[0])));
        const rows: [Buffer, Buffer][] = [];
        for (const [key, vec] of vectors) {
          const [keySpace, rid] = JSON.parse(key) as [string, string];
          if (keySpace === space && wanted.has(rid)) {
            rows.push([Buffer.from(toHex(rid), "utf8"), Buffer.from(toHex(vec), "utf8")]);
          }
        }
        return { columns: ["HEX(`rid`)", "HEX(`vec`)"], rows, affectedRows: 0 };
      }
      if (sql.startsWith("DELETE FROM") && sql.includes("_records")) {
        const id = fromLiteral(/`id` = (X'[0-9a-f]*')/.exec(sql)?.[1] ?? "X''");
        return { columns: [], rows: [], affectedRows: records.delete(id) ? 1 : 0 };
      }
      if (sql.startsWith("DELETE FROM") && sql.includes("_vectors")) {
        const rid = fromLiteral(/`rid` = (X'[0-9a-f]*')/.exec(sql)?.[1] ?? "X''");
        for (const key of [...vectors.keys()]) {
          if ((JSON.parse(key) as [string, string])[1] === rid) {
            vectors.delete(key);
          }
        }
        return { columns: [], rows: [], affectedRows: 0 };
      }
      return { columns: [], rows: [], affectedRows: 0 };
    }
  };
}

function record(id: string, content: string): MemoryRecord {
  return {
    id,
    scope: "agent",
    agentId: "agent-test",
    content,
    tags: [],
    importance: 0.5,
    createdAt: "2026-08-12T00:00:00.000Z",
    updatedAt: "2026-08-12T00:00:00.000Z"
  } as MemoryRecord;
}

describe("MySqlMemoryStore", () => {
  it("creates both tables with AUTO_INCREMENT seq, so insertion order is the DATABASE's", async () => {
    const client = fakeClient();
    await MySqlMemoryStore.open({ client, tablePrefix: "kit", embedder: null, lexical: null });
    const ddl = client.statements.filter((sql) => sql.startsWith("CREATE TABLE"));
    expect(ddl).toHaveLength(2);
    expect(ddl[0]).toContain("`seq` BIGINT NOT NULL AUTO_INCREMENT UNIQUE");
    expect(ddl[0]).toContain("`kit_records`");
    expect(ddl[1]).toContain("PRIMARY KEY (`space`, `rid`)");
  });

  it("writes every value as a hex literal — no SQL string literal ever reaches the wire", async () => {
    const client = fakeClient();
    const store = await MySqlMemoryStore.open({ client, tablePrefix: "kit", embedder: null, lexical: null });
    const hostile = record("r-1", "'; DROP TABLE kit_records; -- \\ \n \"quoted\"");
    await store.putExact(hostile);
    const insert = client.statements.find((sql) => sql.startsWith("INSERT INTO `kit_records`"));
    expect(insert).toBeDefined();
    // Everything after the column list is X'..' literals and SQL keywords; no quote character survives.
    expect(insert).not.toContain("DROP TABLE kit_records; --");
    expect(insert).toContain(hexLiteral(JSON.stringify(hostile)));
    expect(insert).toContain("ON DUPLICATE KEY UPDATE `record` = VALUES(`record`)");
    const [loaded] = await store.list();
    expect(loaded).toEqual(hostile);
  });

  it("round-trips a record BYTE-identically, key order included", async () => {
    const client = fakeClient();
    const store = await MySqlMemoryStore.open({ client, tablePrefix: "kit", embedder: null, lexical: null });
    // Deliberately NOT the canonical key order: the store must not rebuild the record from columns,
    // which is exactly the defect the kit caught in SqliteMemoryStore on 2026-08-07.
    const odd = JSON.parse(
      '{"content":"unusual key order","id":"r-2","scope":"agent","agentId":"a","tags":[],"importance":0.5,"createdAt":"2026-08-12T00:00:00.000Z","updatedAt":"2026-08-12T00:00:00.000Z"}'
    ) as MemoryRecord;
    await store.putExact(odd);
    const [loaded] = await store.list();
    expect(JSON.stringify(loaded)).toBe(JSON.stringify(odd));
  });

  it("reads records in seq order and never in table order", async () => {
    const client = fakeClient();
    const store = await MySqlMemoryStore.open({ client, tablePrefix: "kit", embedder: null, lexical: null });
    for (const id of ["z", "a", "m"]) {
      await store.putExact(record(id, `content ${id}`));
    }
    expect((await store.list()).map((row) => row.id)).toEqual(["z", "a", "m"]);
    expect(client.statements.some((sql) => sql === "SELECT HEX(`record`) FROM `kit_records` ORDER BY `seq`")).toBe(true);
  });

  it("keeps a replaced record's original position", async () => {
    const client = fakeClient();
    const store = await MySqlMemoryStore.open({ client, tablePrefix: "kit", embedder: null, lexical: null });
    for (const id of ["one", "two"]) {
      await store.putExact(record(id, id));
    }
    await store.putExact(record("one", "one, rewritten"));
    expect((await store.list()).map((row) => row.id)).toEqual(["one", "two"]);
  });

  it("deletes a record out of EVERY embedder space, not just the current one", async () => {
    const client = fakeClient();
    const store = await MySqlMemoryStore.open({ client, tablePrefix: "kit", embedder: createForgeEmbedder(8), lexical: null });
    await store.putExact(record("r-3", "vectorised"));
    await store.indexVectors();
    client.vectors.set(vectorKey("some-other-embedder", "r-3"), "[0]");
    expect(await store.delete("r-3")).toBe(true);
    expect([...client.vectors.keys()]).toEqual([]);
  });

  it("serves the embedding leg only for the ids it was ASKED for", async () => {
    const embedder = createForgeEmbedder(8);
    const client = fakeClient();
    const store = await MySqlMemoryStore.open({ client, tablePrefix: "kit", embedder, lexical: null });
    await store.putExact(record("keep", "admitted record"));
    await store.putExact(record("hidden", "not admitted"));
    await store.indexVectors();
    const response = await store.vectorSearch({ text: "admitted", recordIds: ["keep"] } as never);
    expect(response?.matches.map((match) => match.id)).toEqual(["keep"]);
    const lookup = client.statements.find((sql) => sql.startsWith("SELECT HEX(`rid`), HEX(`vec`)"));
    expect(lookup).toContain(hexLiteral("keep"));
    expect(lookup).not.toContain(hexLiteral("hidden"));
  });

  it("declines the leg (rather than inventing one) with no embedder or no ids", async () => {
    const client = fakeClient();
    const store = await MySqlMemoryStore.open({ client, tablePrefix: "kit", embedder: null, lexical: null });
    expect(await store.vectorSearch({ text: "x", recordIds: ["a"] } as never)).toBeUndefined();
    const withEmbedder = await MySqlMemoryStore.open({ client, tablePrefix: "kit", embedder: createForgeEmbedder(8), lexical: null });
    expect(await withEmbedder.vectorSearch({ text: "x", recordIds: [] } as never)).toBeUndefined();
  });

  it("never persists a degraded vector", async () => {
    const client = fakeClient();
    const degraded = { id: "degraded-embedder", embed: async () => [0, 0], embedMany: async (texts: readonly string[]) => texts.map(() => ({ vector: [0, 0], degraded: true })) };
    const store = await MySqlMemoryStore.open({ client, tablePrefix: "kit", embedder: degraded as never, lexical: null });
    await store.putExact(record("r-4", "content"));
    expect(await store.indexVectors()).toBe(0);
    expect(client.vectors.size).toBe(0);
  });

  it("refuses a table prefix that could carry an identifier escape", async () => {
    const client = fakeClient();
    for (const prefix of ["bad`name", "with space", "semi;colon", "", "x".repeat(49)]) {
      await expect(MySqlMemoryStore.open({ client, tablePrefix: prefix, embedder: null, lexical: null })).rejects.toThrow(/tablePrefix/);
    }
  });

  it("reports the auth path the transport took, for a measurement to print", async () => {
    const client = fakeClient();
    const store = await MySqlMemoryStore.open({ client, tablePrefix: "kit", embedder: null, lexical: null });
    expect(store.authPath).toBe("caching_sha2_password/fast");
  });

  it("declares exact retrieval in the type, with no ANN mode to advertise", async () => {
    const client = fakeClient();
    const store = await MySqlMemoryStore.open({ client, tablePrefix: "kit", embedder: createForgeEmbedder(8), lexical: null });
    const described = store.describe();
    expect(described.retrievalMode).toBe("exact");
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(described.capabilities.transactions).toBe(false);
  });
});
