import { describe, expect, it } from "vitest";

import { Neo4jMemoryStore, createNeo4jQueryClient, neo4jQueryApiPresent, type Neo4jQueryClient, type Neo4jRows } from "./memory-neo4j.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/**
 * The Neo4j driver against a FAKE transport — everything that must hold before a daemon is
 * involved: the v2 Query API request shape, that every value travels as a bound PARAMETER rather
 * than inside the statement, and the single `DETACH DELETE` that cleans every embedder space. The
 * live-daemon equivalence bar is `memory-neo4j.docker.test.ts`, which skips honestly when nothing
 * answers.
 */

const EMBEDDER = createForgeEmbedder(8);

interface Ran {
  readonly statement: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

/** Answers a statement that CONTAINS the given substring. Matching on the statement rather than
 * on call order means a test says which query it is answering, and does not silently shift when
 * `open` gains a statement. */
type Answer = readonly [match: string, rows: Neo4jRows];

function fakeClient(answers: readonly Answer[] = []): Neo4jQueryClient & { ran: Ran[] } {
  const ran: Ran[] = [];
  const remaining = [...answers];
  return {
    ran,
    async run(statement, parameters = {}): Promise<Neo4jRows> {
      ran.push({ statement, parameters });
      const index = remaining.findIndex(([match]) => statement.includes(match));
      return index === -1 ? { fields: [], values: [] } : (remaining.splice(index, 1)[0] as Answer)[1];
    }
  };
}

const rows = (values: unknown[][]): Neo4jRows => ({ fields: ["col"], values });

describe("createNeo4jQueryClient", () => {
  it("POSTs {statement, parameters} to the v2 Query API and reads data.fields/data.values", async () => {
    let seen: { url?: string; init?: RequestInit } = {};
    const client = createNeo4jQueryClient({
      url: "http://host:7474/",
      username: "neo4j",
      password: "secret",
      fetch: (async (url: string, init: RequestInit) => {
        seen = { url, init };
        return new Response(JSON.stringify({ data: { fields: ["one"], values: [[1]] } }), { status: 202 });
      }) as unknown as typeof fetch
    });
    expect(await client.run("RETURN 1 AS one", { a: 2 })).toEqual({ fields: ["one"], values: [[1]] });
    expect(seen.url).toBe("http://host:7474/db/neo4j/query/v2");
    expect(JSON.parse(String(seen.init?.body))).toEqual({ statement: "RETURN 1 AS one", parameters: { a: 2 } });
    expect((seen.init?.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from("neo4j:secret").toString("base64")}`);
  });

  it("addresses the database the caller named", async () => {
    let path = "";
    const client = createNeo4jQueryClient({
      database: "graph two",
      fetch: (async (url: string) => {
        path = url;
        return new Response("{}", { status: 202 });
      }) as unknown as typeof fetch
    });
    await client.run("RETURN 1");
    expect(path).toContain("/db/graph%20two/query/v2");
  });

  it("names a 404 as a server predating the v2 Query API, not as a transient error", async () => {
    const client = createNeo4jQueryClient({
      fetch: (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch
    });
    await expect(client.run("RETURN 1")).rejects.toThrow(/requires Neo4j 5\.23\+/);
  });

  it("carries the server's own words on any other failure", async () => {
    const client = createNeo4jQueryClient({
      fetch: (async () => new Response('{"errors":[{"message":"Invalid input"}]}', { status: 400 })) as unknown as typeof fetch
    });
    await expect(client.run("NONSENSE")).rejects.toThrow(/400.*Invalid input/s);
  });

  it("omits the Authorization header when no credentials were given", async () => {
    let headers: Record<string, string> = {};
    const client = createNeo4jQueryClient({
      fetch: (async (_url: string, init: RequestInit) => {
        headers = init.headers as Record<string, string>;
        return new Response("{}", { status: 202 });
      }) as unknown as typeof fetch
    });
    await client.run("RETURN 1");
    expect(headers.authorization).toBeUndefined();
  });
});

describe("Neo4jMemoryStore", () => {
  it("creates its indexes with the server's own idempotence at open", async () => {
    const client = fakeClient();
    await Neo4jMemoryStore.open({ client, embedder: null, lexical: null });
    expect(client.ran[0]?.statement).toContain("CREATE INDEX omega_record_id IF NOT EXISTS");
    expect(client.ran[1]?.statement).toContain("CREATE INDEX omega_vector_space IF NOT EXISTS");
  });

  it("sends the tenancy prefix as a PARAMETER, never inside the statement", async () => {
    const client = fakeClient();
    const store = await Neo4jMemoryStore.open({ client, keyPrefix: "tenant' OR true //", embedder: null, lexical: null });
    await store.list();
    const load = client.ran.find((entry) => entry.statement.includes("RETURN r.rec"));
    expect(load?.statement).not.toContain("tenant");
    expect(load?.parameters.prefix).toBe("tenant' OR true //");
  });

  it("stores the record as the exact JSON string and reads back the same bytes", async () => {
    const writer = fakeClient();
    const store = await Neo4jMemoryStore.open({ client: writer, embedder: null, lexical: null });
    const record = await store.put({ scope: "agent", agentId: "a", content: 'quotes " and \\ and é', tags: ["t"], importance: 0.5 });
    const merge = writer.ran.find((entry) => entry.statement.includes("MERGE (r:OmegaRecord"));
    expect(merge?.parameters.rec).toBe(JSON.stringify(record));

    const reader = fakeClient([["RETURN r.rec AS rec ORDER BY r.seq", rows([[JSON.stringify(record)]])]]);
    const second = await Neo4jMemoryStore.open({ client: reader, embedder: null, lexical: null });
    expect(JSON.stringify(await second.list())).toBe(JSON.stringify([record]));
  });

  it("orders the record load by the stored seq — the DATABASE does the sort", async () => {
    const client = fakeClient();
    const store = await Neo4jMemoryStore.open({ client, embedder: null, lexical: null });
    await store.list();
    expect(client.ran.some((entry) => entry.statement.includes("RETURN r.rec AS rec ORDER BY r.seq"))).toBe(true);
  });

  it("keeps a replaced record's seq and gives a new record the next one", async () => {
    const client = fakeClient();
    const store = await Neo4jMemoryStore.open({ client, embedder: null, lexical: null });
    const first = await store.put({ scope: "agent", agentId: "a", content: "one", tags: [], importance: 0.5 });
    await store.put({ scope: "agent", agentId: "a", content: "two", tags: [], importance: 0.5 });
    await store.putExact({ ...first, content: "one revised" });
    expect(client.ran.filter((entry) => entry.statement.includes("MERGE (r:OmegaRecord")).map((entry) => entry.parameters.seq)).toEqual([1, 2, 1]);
  });

  it("re-learns the sequence at open from what the database holds", async () => {
    const client = fakeClient([["RETURN r.rid AS rid, r.seq AS seq", { fields: ["rid", "seq"], values: [["a", 4], ["b", 9]] }]]);
    const store = await Neo4jMemoryStore.open({ client, embedder: null, lexical: null });
    await store.put({ scope: "agent", agentId: "a", content: "next", tags: [], importance: 0.5 });
    const merge = client.ran.find((entry) => entry.statement.includes("MERGE (r:OmegaRecord"));
    expect(merge?.parameters.seq).toBe(10);
  });

  it("cleans a record's vectors in EVERY embedder space with one DETACH DELETE", async () => {
    const client = fakeClient([["MATCH (r:OmegaRecord {prefix:$prefix, rid:$rid}) RETURN r.rid AS rid", rows([["x"]])]]);
    const store = await Neo4jMemoryStore.open({ client, embedder: null, lexical: null });
    expect(await store.delete("some-id")).toBe(true);
    const detaches = client.ran.filter((entry) => entry.statement.includes("DETACH DELETE"));
    expect(detaches).toHaveLength(1);
    expect(detaches[0]?.statement).toContain("OPTIONAL MATCH (v:OmegaVector)-[:VECTOR_OF]->(r)");
  });

  it("reports a delete of an absent record as false", async () => {
    const client = fakeClient();
    const store = await Neo4jMemoryStore.open({ client, embedder: null, lexical: null });
    expect(await store.delete("absent")).toBe(false);
  });

  it("asks the vector leg only for the admitted ids, and only in this embedder's space", async () => {
    const client = fakeClient();
    const store = await Neo4jMemoryStore.open({ client, embedder: EMBEDDER, lexical: null });
    await store.vectorSearch({ text: "hello", recordIds: ["keep-1", "keep-2"] });
    const lookup = client.ran.find((entry) => entry.statement.includes("v.vec AS vec"));
    expect(lookup?.statement).toContain("WHERE r.rid IN $ids");
    expect(lookup?.parameters.ids).toEqual(["keep-1", "keep-2"]);
    expect(lookup?.parameters.space).toBe(EMBEDDER.id);
  });

  it("declines the vector leg with no admitted ids rather than serving everything", async () => {
    const store = await Neo4jMemoryStore.open({ client: fakeClient(), embedder: EMBEDDER, lexical: null });
    expect(await store.vectorSearch({ text: "hello", recordIds: [] })).toBeUndefined();
  });

  it("declares itself exact-only — there is no ANN mode to advertise", async () => {
    const store = await Neo4jMemoryStore.open({ client: fakeClient(), embedder: null, lexical: null });
    expect(store.describe().retrievalMode).toBe("exact");
  });
});

describe("neo4jQueryApiPresent", () => {
  it("reads the product, the version and the query endpoint from the discovery document", async () => {
    const answering = (async () =>
      new Response(
        JSON.stringify({ neo4j_version: "5.26.29", neo4j_edition: "community", query: "http://h:7474/db/{databaseName}/query/v2" })
      )) as unknown as typeof fetch;
    expect(await neo4jQueryApiPresent("http://h:7474", answering)).toEqual({ present: true, version: "5.26.29" });
  });

  it("is false for a server whose discovery document has no v2 query endpoint", async () => {
    const older = (async () => new Response(JSON.stringify({ neo4j_version: "5.10.0", transaction: "http://h/db/{db}/tx" }))) as unknown as typeof fetch;
    expect(await neo4jQueryApiPresent("http://h:7474", older)).toEqual({ present: false, version: "5.10.0" });
  });

  it("is false — never a throw — when nothing answers the port", async () => {
    const dead = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    expect(await neo4jQueryApiPresent("http://h:7474", dead)).toEqual({ present: false });
  });
});
