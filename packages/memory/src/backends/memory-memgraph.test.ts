import { describe, expect, it } from "vitest";

import { MemgraphMemoryStore, memgraphStorageInfo } from "./memory-memgraph.js";
import type { BoltQueryClient, BoltRunResult } from "./memory-memgraph-client.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/**
 * The Memgraph driver against a FAKE Bolt transport — everything that must hold before a daemon is
 * involved: Memgraph's OWN index DDL (Neo4j's is not accepted, so the two drivers cannot share the
 * statement even though they share the graph shape), values as bound parameters, and the single
 * `DETACH DELETE` that cleans every embedder space. The codec beneath this is proved in
 * `memory-bolt-packstream.test.ts`; the live-daemon equivalence bar is
 * `memory-memgraph.docker.test.ts`, which skips honestly when nothing answers.
 */

const EMBEDDER = createForgeEmbedder(8);

interface Ran {
  readonly statement: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

/** Answers a statement that CONTAINS the given substring. Matching on the statement rather than
 * on call order means a test says which query it is answering, and does not silently shift when
 * `open` gains a statement. */
type Answer = readonly [match: string, rows: BoltRunResult];

function fakeClient(answers: readonly Answer[] = []): BoltQueryClient & { ran: Ran[] } {
  const ran: Ran[] = [];
  const remaining = [...answers];
  return {
    ran,
    async run(statement, parameters = {}): Promise<BoltRunResult> {
      ran.push({ statement, parameters });
      const index = remaining.findIndex(([match]) => statement.includes(match));
      return index === -1 ? { fields: [], values: [] } : (remaining.splice(index, 1)[0] as Answer)[1];
    }
  };
}

const rows = (values: unknown[][]): BoltRunResult => ({ fields: ["col"], values: values as BoltRunResult["values"] });

describe("MemgraphMemoryStore", () => {
  it("uses MEMGRAPH's index DDL, not Neo4j's", async () => {
    const client = fakeClient();
    await MemgraphMemoryStore.open({ client, embedder: null, lexical: null });
    expect(client.ran[0]?.statement).toBe("CREATE INDEX ON :OmegaRecord(rid)");
    expect(client.ran[1]?.statement).toBe("CREATE INDEX ON :OmegaVector(space)");
    // Neo4j's form would be silently wrong here, so assert its absence rather than trusting a comment.
    expect(client.ran.some((entry) => entry.statement.includes("IF NOT EXISTS FOR"))).toBe(false);
  });

  it("sends the tenancy prefix as a PARAMETER, never inside the statement", async () => {
    const client = fakeClient();
    const store = await MemgraphMemoryStore.open({ client, keyPrefix: "tenant' OR true //", embedder: null, lexical: null });
    await store.list();
    const load = client.ran.find((entry) => entry.statement.includes("RETURN r.rec"));
    expect(load?.statement).not.toContain("tenant");
    expect(load?.parameters.prefix).toBe("tenant' OR true //");
  });

  it("stores the record as the exact JSON string and reads back the same bytes", async () => {
    const writer = fakeClient();
    const store = await MemgraphMemoryStore.open({ client: writer, embedder: null, lexical: null });
    const record = await store.put({ scope: "agent", agentId: "a", content: 'quotes " and \\ and é', tags: ["t"], importance: 0.5 });
    const merge = writer.ran.find((entry) => entry.statement.includes("MERGE (r:OmegaRecord"));
    expect(merge?.parameters.rec).toBe(JSON.stringify(record));

    const reader = fakeClient([["RETURN r.rec AS rec ORDER BY r.seq", rows([[JSON.stringify(record)]])]]);
    const second = await MemgraphMemoryStore.open({ client: reader, embedder: null, lexical: null });
    expect(JSON.stringify(await second.list())).toBe(JSON.stringify([record]));
  });

  it("orders the record load by the stored seq — the DATABASE does the sort", async () => {
    const client = fakeClient();
    const store = await MemgraphMemoryStore.open({ client, embedder: null, lexical: null });
    await store.list();
    expect(client.ran.some((entry) => entry.statement.includes("RETURN r.rec AS rec ORDER BY r.seq"))).toBe(true);
  });

  it("keeps a replaced record's seq and gives a new record the next one", async () => {
    const client = fakeClient();
    const store = await MemgraphMemoryStore.open({ client, embedder: null, lexical: null });
    const first = await store.put({ scope: "agent", agentId: "a", content: "one", tags: [], importance: 0.5 });
    await store.put({ scope: "agent", agentId: "a", content: "two", tags: [], importance: 0.5 });
    await store.putExact({ ...first, content: "one revised" });
    expect(client.ran.filter((entry) => entry.statement.includes("MERGE (r:OmegaRecord")).map((entry) => entry.parameters.seq)).toEqual([1, 2, 1]);
  });

  it("re-learns the sequence at open from what the database holds", async () => {
    const client = fakeClient([["RETURN r.rid AS rid, r.seq AS seq", { fields: ["rid", "seq"], values: [["a", 4], ["b", 9]] }]]);
    const store = await MemgraphMemoryStore.open({ client, embedder: null, lexical: null });
    await store.put({ scope: "agent", agentId: "a", content: "next", tags: [], importance: 0.5 });
    expect(client.ran.find((entry) => entry.statement.includes("MERGE (r:OmegaRecord"))?.parameters.seq).toBe(10);
  });

  it("cleans a record's vectors in EVERY embedder space with one DETACH DELETE", async () => {
    const client = fakeClient([["MATCH (r:OmegaRecord {prefix:$prefix, rid:$rid}) RETURN r.rid AS rid", rows([["x"]])]]);
    const store = await MemgraphMemoryStore.open({ client, embedder: null, lexical: null });
    expect(await store.delete("some-id")).toBe(true);
    const detaches = client.ran.filter((entry) => entry.statement.includes("DETACH DELETE"));
    expect(detaches).toHaveLength(1);
    expect(detaches[0]?.statement).toContain("OPTIONAL MATCH (v:OmegaVector)-[:VECTOR_OF]->(r)");
  });

  it("reports a delete of an absent record as false", async () => {
    const client = fakeClient();
    const store = await MemgraphMemoryStore.open({ client, embedder: null, lexical: null });
    expect(await store.delete("absent")).toBe(false);
  });

  it("asks the vector leg only for the admitted ids, and only in this embedder's space", async () => {
    const client = fakeClient();
    const store = await MemgraphMemoryStore.open({ client, embedder: EMBEDDER, lexical: null });
    await store.vectorSearch({ text: "hello", recordIds: ["keep-1", "keep-2"] });
    const lookup = client.ran.find((entry) => entry.statement.includes("v.vec AS vec"));
    expect(lookup?.statement).toContain("WHERE r.rid IN $ids");
    expect(lookup?.parameters.ids).toEqual(["keep-1", "keep-2"]);
    expect(lookup?.parameters.space).toBe(EMBEDDER.id);
  });

  it("restores the admitted order the traversal did not preserve", async () => {
    const client = fakeClient([["v.vec AS vec", { fields: ["rid", "vec"], values: [["keep-2", "[2]"], ["keep-1", "[1]"]] }]]);
    const store = await MemgraphMemoryStore.open({ client, embedder: EMBEDDER, lexical: null });
    const answer = await store.vectorSearch({ text: "hello", recordIds: ["keep-1", "keep-2"] });
    expect(answer?.matches.map((match) => match.id)).toEqual(["keep-1", "keep-2"]);
  });

  it("declines the vector leg with no admitted ids rather than serving everything", async () => {
    const store = await MemgraphMemoryStore.open({ client: fakeClient(), embedder: EMBEDDER, lexical: null });
    expect(await store.vectorSearch({ text: "hello", recordIds: [] })).toBeUndefined();
  });

  it("declares itself exact-only — there is no ANN mode to advertise", async () => {
    const store = await MemgraphMemoryStore.open({ client: fakeClient(), embedder: null, lexical: null });
    expect(store.describe().retrievalMode).toBe("exact");
  });
});

describe("memgraphStorageInfo", () => {
  it("is the identity assertion, because the Bolt banner CLAIMS to be Neo4j", async () => {
    // The literal string Memgraph v3.12.0 answered HELLO with, observed on the wire. A probe that
    // trusted this would call Memgraph "Neo4j"; a probe that required its absence would reject
    // Memgraph. Neither is an identity test, which is why this function runs a statement instead.
    const banner = "Neo4j/v5.11.0 compatible graph database server - Memgraph";
    expect(banner).toContain("Neo4j");
    expect(banner).toContain("Memgraph");

    const memgraph: BoltQueryClient = {
      async run(): Promise<BoltRunResult> {
        return { fields: ["storage info", "value"], values: [["vertex_count", 0]] };
      }
    };
    expect(await memgraphStorageInfo(memgraph)).toBe(true);
  });

  it("is false — never a throw — for a server that does not know the statement", async () => {
    const neo4j: BoltQueryClient = {
      async run(): Promise<BoltRunResult> {
        throw new Error("Neo.ClientError.Statement.SyntaxError: Invalid input 'STORAGE'");
      }
    };
    expect(await memgraphStorageInfo(neo4j)).toBe(false);
  });

  it("is false when the statement runs but answers nothing", async () => {
    const empty: BoltQueryClient = {
      async run(): Promise<BoltRunResult> {
        return { fields: [], values: [] };
      }
    };
    expect(await memgraphStorageInfo(empty)).toBe(false);
  });
});
