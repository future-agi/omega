import { describe, expect, it } from "vitest";

import { FalkorDbMemoryStore, falkorDecode, falkorEncode, falkorGraphModulePresent, falkorQuery } from "./memory-falkordb.js";
import type { RedisCommandClient, RedisReply } from "./memory-redis-client.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/**
 * The FalkorDB driver against a FAKE RESP transport — everything that must hold before a daemon is
 * involved: the Cypher a statement produces, the base64url construction that makes injection
 * impossible rather than unlikely, the truncation guard, and the single `DETACH DELETE` that
 * cleans every embedder space. The live-daemon equivalence bar is
 * `memory-falkordb.docker.test.ts`, which skips honestly when nothing answers.
 */

const EMBEDDER = createForgeEmbedder(8);

interface Recorded {
  readonly args: readonly string[];
}

/** A RESP transport that records commands and answers a `GRAPH.QUERY` whose Cypher CONTAINS the
 * given substring. Matching on the statement rather than on call order means a test says which
 * query it is answering, and does not silently shift when `open` gains a statement. */
type Answer = readonly [match: string, rows: RedisReply[][]];

function fakeClient(answers: readonly Answer[] = [], options: { resultSetSize?: number } = {}): RedisCommandClient & { sent: Recorded[]; queries: string[] } {
  const sent: Recorded[] = [];
  const queries: string[] = [];
  const remaining = [...answers];
  return {
    sent,
    queries,
    async send(...args: readonly string[]): Promise<RedisReply> {
      sent.push({ args });
      if (args[0] === "GRAPH.CONFIG") {
        return ["RESULTSET_SIZE", options.resultSetSize ?? 10000];
      }
      if (args[0] === "GRAPH.QUERY") {
        const cypher = args[2] ?? "";
        queries.push(cypher);
        const index = remaining.findIndex(([match]) => cypher.includes(match));
        return index === -1 ? [[], [], []] : rowsReply((remaining.splice(index, 1)[0] as Answer)[1]);
      }
      return "OK";
    }
  };
}

/** The shape a `GRAPH.QUERY` RETURN answers with: [header, rows, stats]. */
const rowsReply = (rows: RedisReply[][]): RedisReply => [["col"], rows, ["stats"]];

describe("falkorEncode / falkorDecode", () => {
  it("round-trips the float and unicode strings this program uses as canaries", () => {
    for (const value of ["0.12345678901234568", "1e-9", "é café", '{"a":1,"b":"x"}']) {
      expect(falkorDecode(falkorEncode(value))).toBe(value);
    }
  });

  it("emits only characters that cannot break out of a single-quoted Cypher literal", () => {
    // Every control character here is an ESCAPE, never a raw byte in this file: a literal NUL in
    // source is what `check-repository-hygiene.mjs` rejects, and it is the exact defect the
    // 2026-08-08 tranche wrote twice. The VALUE still carries them, which is the point.
    const hostile = "' OR 1=1 // \"\\\n\r\u0000\t é";
    expect(falkorEncode(hostile)).toMatch(/^[A-Za-z0-9_-]*$/);
    expect(falkorDecode(falkorEncode(hostile))).toBe(hostile);
  });
});

describe("falkorQuery", () => {
  it("returns the query untouched when there are no parameters", () => {
    expect(falkorQuery("MATCH (n) RETURN n")).toBe("MATCH (n) RETURN n");
  });

  it("builds the CYPHER prefix FalkorDB parses parameters from", () => {
    expect(falkorQuery("RETURN $a", { a: "hi" })).toBe(`CYPHER a='${falkorEncode("hi")}' RETURN $a`);
  });

  it("writes a finite number as a decimal literal, not as base64", () => {
    expect(falkorQuery("RETURN $n", { n: 12 })).toBe("CYPHER n=12 RETURN $n");
  });

  it("refuses a number with no Cypher literal rather than emitting a broken query", () => {
    expect(() => falkorQuery("RETURN $n", { n: Number.NaN })).toThrow(/no Cypher literal/);
    expect(() => falkorQuery("RETURN $n", { n: Number.POSITIVE_INFINITY })).toThrow(/no Cypher literal/);
  });

  it("encodes a list parameter element by element", () => {
    expect(falkorQuery("RETURN $ids", { ids: ["a", "b"] })).toBe(`CYPHER ids=['${falkorEncode("a")}','${falkorEncode("b")}'] RETURN $ids`);
  });

  it("refuses a parameter NAME that is not an identifier — names are Cypher source", () => {
    expect(() => falkorQuery("RETURN 1", { "x' RETURN 1 //": "v" })).toThrow(/not an identifier/);
  });

  it("cannot be broken out of by a value, however hostile", () => {
    const query = falkorQuery("MATCH (r:Record {rid:$rid}) RETURN r", { rid: `a' DELETE r //` });
    expect(query).not.toContain("DELETE r");
    expect(query.match(/'/g)).toHaveLength(2);
  });
});

describe("FalkorDbMemoryStore", () => {
  it("names the graph key as a command ARGUMENT, never inside the query", async () => {
    const client = fakeClient();
    const store = await FalkorDbMemoryStore.open({ client, graphName: "tenant one's graph", embedder: null, lexical: null });
    await store.list();
    const query = client.sent.find((entry) => entry.args[0] === "GRAPH.QUERY");
    expect(query?.args[1]).toBe("tenant one's graph");
    expect(query?.args[2]).not.toContain("tenant one's graph");
  });

  it("stores the record as the exact JSON string and reads back the same bytes", async () => {
    const written = fakeClient();
    const store = await FalkorDbMemoryStore.open({ client: written, embedder: null, lexical: null });
    const record = await store.put({ scope: "agent", agentId: "a", content: 'quotes " and \\ and é', tags: ["t"], importance: 0.5 });
    const merge = written.queries.find((query) => query.includes("MERGE (r:Record"));
    expect(merge).toBeDefined();
    const encoded = /rec='([A-Za-z0-9_-]+)'/.exec(merge ?? "")?.[1];
    expect(encoded).toBeDefined();
    expect(falkorDecode(encoded ?? "")).toBe(JSON.stringify(record));

    const reader = fakeClient([["RETURN r.rec ORDER BY r.seq", [[falkorEncode(JSON.stringify(record))]]]]);
    const second = await FalkorDbMemoryStore.open({ client: reader, embedder: null, lexical: null });
    expect(JSON.stringify(await second.list())).toBe(JSON.stringify([record]));
  });

  it("orders the record load by the stored seq — the DATABASE does the sort", async () => {
    const client = fakeClient();
    const store = await FalkorDbMemoryStore.open({ client, embedder: null, lexical: null });
    await store.list();
    expect(client.queries.some((query) => query.includes("RETURN r.rec ORDER BY r.seq"))).toBe(true);
  });

  it("keeps a replaced record's seq and gives a new record the next one", async () => {
    const client = fakeClient();
    const store = await FalkorDbMemoryStore.open({ client, embedder: null, lexical: null });
    const first = await store.put({ scope: "agent", agentId: "a", content: "one", tags: [], importance: 0.5 });
    await store.put({ scope: "agent", agentId: "a", content: "two", tags: [], importance: 0.5 });
    await store.putExact({ ...first, content: "one revised" });
    const seqs = client.queries.filter((query) => query.includes("MERGE (r:Record")).map((query) => /seq=(\d+)/.exec(query)?.[1]);
    expect(seqs).toEqual(["1", "2", "1"]);
  });

  it("cleans a record's vectors in EVERY embedder space with one DETACH DELETE", async () => {
    const client = fakeClient([["MATCH (r:Record {rid:$rid}) RETURN r.rid", [["x"]]]]);
    const store = await FalkorDbMemoryStore.open({ client, embedder: null, lexical: null });
    expect(await store.delete("some-id")).toBe(true);
    const detach = client.queries.find((query) => query.includes("DETACH DELETE"));
    expect(detach).toContain("OPTIONAL MATCH (v:Vector)-[:VECTOR_OF]->(r)");
    // No enumeration of spaces anywhere: the edge already knows which vectors are the record's.
    expect(client.queries.filter((query) => query.includes("DETACH DELETE"))).toHaveLength(1);
  });

  it("reports a delete of an absent record as false", async () => {
    const client = fakeClient();
    const store = await FalkorDbMemoryStore.open({ client, embedder: null, lexical: null });
    expect(await store.delete("absent")).toBe(false);
  });

  it("THROWS when a load lands exactly on the server's RESULTSET_SIZE — never a silent short read", async () => {
    const truncated = Array.from({ length: 3 }, () => [falkorEncode('{"id":"x","content":"c","scope":"agent"}')]);
    const client = fakeClient([["RETURN r.rec ORDER BY r.seq", truncated]], { resultSetSize: 3 });
    const store = await FalkorDbMemoryStore.open({ client, embedder: null, lexical: null });
    await expect(store.list()).rejects.toThrow(/RESULTSET_SIZE \(3\)/);
  });

  it("does not guard when the server reports an unbounded result set", async () => {
    const client = fakeClient([], { resultSetSize: 0 });
    const store = await FalkorDbMemoryStore.open({ client, embedder: null, lexical: null });
    await expect(store.list()).resolves.toEqual([]);
  });

  it("swallows only the duplicate-index error at open", async () => {
    const angry: RedisCommandClient = {
      async send(...args: readonly string[]): Promise<RedisReply> {
        if (args[0] === "GRAPH.CONFIG") {
          return ["RESULTSET_SIZE", 10000];
        }
        if (args[0] === "GRAPH.QUERY" && (args[2] ?? "").includes("CREATE INDEX")) {
          throw new Error("redis: Attribute 'rid' is already indexed");
        }
        return [[], [], []];
      }
    };
    await expect(FalkorDbMemoryStore.open({ client: angry, embedder: null, lexical: null })).resolves.toBeDefined();

    const hostile: RedisCommandClient = {
      async send(...args: readonly string[]): Promise<RedisReply> {
        if (args[0] === "GRAPH.CONFIG") {
          return ["RESULTSET_SIZE", 10000];
        }
        throw new Error("redis: OOM command not allowed");
      }
    };
    await expect(FalkorDbMemoryStore.open({ client: hostile, embedder: null, lexical: null })).rejects.toThrow(/OOM/);
  });

  it("asks the vector leg only for the admitted ids, and only in this embedder's space", async () => {
    const client = fakeClient();
    const store = await FalkorDbMemoryStore.open({ client, embedder: EMBEDDER, lexical: null });
    await store.vectorSearch({ text: "hello", recordIds: ["keep-1", "keep-2"] });
    const lookup = client.queries.find((query) => query.includes("v.vec"));
    expect(lookup).toContain("WHERE r.rid IN $ids");
    expect(lookup).toContain(falkorEncode("keep-1"));
    expect(lookup).toContain(falkorEncode(EMBEDDER.id ?? "unknown"));
  });

  it("declines the vector leg with no admitted ids rather than serving everything", async () => {
    const client = fakeClient();
    const store = await FalkorDbMemoryStore.open({ client, embedder: EMBEDDER, lexical: null });
    expect(await store.vectorSearch({ text: "hello", recordIds: [] })).toBeUndefined();
  });

  it("declares itself exact-only — there is no ANN mode to advertise", async () => {
    const store = await FalkorDbMemoryStore.open({ client: fakeClient(), embedder: null, lexical: null });
    expect(store.describe().retrievalMode).toBe("exact");
  });
});

describe("falkorGraphModulePresent", () => {
  it("is true only when the graph module is loaded — an open Redis port is not FalkorDB", async () => {
    const withGraph: RedisCommandClient = {
      async send(): Promise<RedisReply> {
        return [
          ["name", "vectorset", "ver", 1],
          ["name", "graph", "ver", 42002]
        ];
      }
    };
    const plainRedis: RedisCommandClient = {
      async send(): Promise<RedisReply> {
        return [];
      }
    };
    expect(await falkorGraphModulePresent(withGraph)).toBe(true);
    expect(await falkorGraphModulePresent(plainRedis)).toBe(false);
  });
});
