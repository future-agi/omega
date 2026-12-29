import { describe, expect, it } from "vitest";

import {
  HydraDbMemoryStore,
  HydraDbQueryError,
  createHydraDbQueryClient,
  hydraDbRecordNodeId,
  type HydraDbQueryClient,
  type HydraDbRows,
} from "./memory-hydradb.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/**
 * The HydraDB driver against a FAKE transport: no index DDL, hashed integer ids, UNWIND upserts,
 * deletes without OPTIONAL MATCH, and the HTTP client's request and cell decoding. The live
 * suite is `memory-hydradb.docker.test.ts`, which skips honestly when nothing answers.
 */

const EMBEDDER = createForgeEmbedder(8);

interface Ran {
  readonly statement: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

type Answer = readonly [match: string, rows: HydraDbRows];

function fakeClient(answers: readonly Answer[] = []): HydraDbQueryClient & { ran: Ran[] } {
  const ran: Ran[] = [];
  const remaining = [...answers];
  return {
    ran,
    async run(statement, parameters = {}): Promise<HydraDbRows> {
      ran.push({ statement, parameters });
      const index = remaining.findIndex(([match]) => statement.includes(match));
      return index === -1
        ? { fields: [], values: [] }
        : (remaining.splice(index, 1)[0] as Answer)[1];
    },
  };
}

const rows = (values: unknown[][]): HydraDbRows => ({ fields: ["col"], values });

describe("HydraDbMemoryStore", () => {
  it("sends no CREATE INDEX or other DDL at open", async () => {
    const client = fakeClient();
    await HydraDbMemoryStore.open({ client, embedder: null, lexical: null });
    expect(client.ran.some((entry) => /CREATE\s+INDEX/i.test(entry.statement))).toBe(false);
    expect(client.ran.every((entry) => entry.statement.startsWith("MATCH "))).toBe(true);
  });

  it("sends the tenancy prefix as a PARAMETER, never inside the statement", async () => {
    const client = fakeClient();
    const store = await HydraDbMemoryStore.open({
      client,
      keyPrefix: "tenant' OR true //",
      embedder: null,
      lexical: null,
    });
    await store.list();
    const load = client.ran.find((entry) => entry.statement.includes("RETURN r.rec"));
    expect(load?.statement).not.toContain("tenant");
    expect(load?.parameters.prefix).toBe("tenant' OR true //");
  });

  it("stores the record as the exact JSON string and reads back the same bytes", async () => {
    const writer = fakeClient();
    const store = await HydraDbMemoryStore.open({ client: writer, embedder: null, lexical: null });
    const record = await store.put({
      scope: "agent",
      agentId: "a",
      content: 'quotes " and \\ and é',
      tags: ["t"],
      importance: 0.5,
    });
    const upsert = writer.ran.find((entry) =>
      entry.statement.includes("UNWIND $rows AS row MERGE (n {id: row.id}) SET n:OmegaRecord"),
    );
    const written = (upsert?.parameters.rows as { rec: string }[] | undefined)?.[0];
    expect(written?.rec).toBe(JSON.stringify(record));

    const reader = fakeClient([
      ["RETURN r.rec AS rec, r.seq AS seq", rows([[JSON.stringify(record), 1]])],
    ]);
    const second = await HydraDbMemoryStore.open({ client: reader, embedder: null, lexical: null });
    expect(JSON.stringify(await second.list())).toBe(JSON.stringify([record]));
  });

  it("hashes a deterministic non-negative safe integer id and keeps the string rid", async () => {
    const prefix = "omega_memory";
    const first = hydraDbRecordNodeId(prefix, "rid-a");
    const again = hydraDbRecordNodeId(prefix, "rid-a");
    const otherPrefix = hydraDbRecordNodeId("other", "rid-a");
    expect(first).toBe(again);
    expect(first).not.toBe(otherPrefix);
    expect(Number.isSafeInteger(first)).toBe(true);
    expect(first).toBeGreaterThanOrEqual(0);

    const client = fakeClient();
    const store = await HydraDbMemoryStore.open({
      client,
      keyPrefix: prefix,
      embedder: null,
      lexical: null,
    });
    const record = await store.put({
      scope: "agent",
      agentId: "a",
      content: "one",
      tags: [],
      importance: 0.5,
    });
    const upsert = client.ran.find((entry) => entry.statement.includes("SET n:OmegaRecord"));
    const row = (upsert?.parameters.rows as { id: number; rid: string }[] | undefined)?.[0];
    expect(row?.id).toBe(hydraDbRecordNodeId(prefix, record.id));
    expect(row?.rid).toBe(record.id);
    expect(typeof row?.rid).toBe("string");
  });

  it("writes records with the UNWIND vertex upsert and one SET label", async () => {
    const client = fakeClient();
    const store = await HydraDbMemoryStore.open({ client, embedder: null, lexical: null });
    await store.put({ scope: "agent", agentId: "a", content: "one", tags: [], importance: 0.5 });
    const upsert = client.ran.find((entry) => entry.statement.includes("SET n:OmegaRecord"));
    expect(upsert?.statement).toBe(
      "UNWIND $rows AS row MERGE (n {id: row.id}) SET n:OmegaRecord, n.prefix = row.prefix, n.rid = row.rid, n.rec = row.rec, n.seq = row.seq, n.bucket = row.bucket",
    );
  });

  it("keeps a replaced record's seq and gives a new record the next one", async () => {
    const client = fakeClient();
    const store = await HydraDbMemoryStore.open({ client, embedder: null, lexical: null });
    const first = await store.put({
      scope: "agent",
      agentId: "a",
      content: "one",
      tags: [],
      importance: 0.5,
    });
    await store.put({ scope: "agent", agentId: "a", content: "two", tags: [], importance: 0.5 });
    await store.putExact({ ...first, content: "one revised" });
    const seqs = client.ran
      .filter((entry) => entry.statement.includes("SET n:OmegaRecord"))
      .map((entry) => (entry.parameters.rows as { seq: number }[])[0]?.seq);
    expect(seqs).toEqual([1, 2, 1]);
  });

  it("re-learns the sequence at open from what the database holds", async () => {
    const client = fakeClient([
      [
        "RETURN r.rid AS rid, r.seq AS seq",
        {
          fields: ["rid", "seq"],
          values: [
            ["a", 4],
            ["b", 9],
          ],
        },
      ],
    ]);
    const store = await HydraDbMemoryStore.open({ client, embedder: null, lexical: null });
    await store.put({ scope: "agent", agentId: "a", content: "next", tags: [], importance: 0.5 });
    const upsert = client.ran.find((entry) => entry.statement.includes("SET n:OmegaRecord"));
    expect((upsert?.parameters.rows as { seq: number }[])[0]?.seq).toBe(10);
  });

  it("deletes vectors then the record, with no OPTIONAL MATCH", async () => {
    const client = fakeClient([
      [
        "MATCH (r:OmegaRecord {id: $id}) WHERE r.prefix = $prefix RETURN r.rid AS rid",
        rows([["x"]]),
      ],
    ]);
    const store = await HydraDbMemoryStore.open({ client, embedder: null, lexical: null });
    expect(await store.delete("some-id")).toBe(true);
    expect(client.ran.some((entry) => entry.statement.includes("OPTIONAL MATCH"))).toBe(false);
    const detaches = client.ran.filter((entry) => entry.statement.includes("DETACH DELETE"));
    expect(detaches).toHaveLength(2);
    expect(detaches[0]?.statement).toContain(
      "MATCH (v:OmegaVector)-[:VECTOR_OF]->(r:OmegaRecord {id: $id})",
    );
    expect(detaches[1]?.statement).toContain("MATCH (r:OmegaRecord {id: $id})");
  });

  it("reports a delete of an absent record as false", async () => {
    const client = fakeClient();
    const store = await HydraDbMemoryStore.open({ client, embedder: null, lexical: null });
    expect(await store.delete("absent")).toBe(false);
  });

  it("asks the vector leg only for the admitted ids, and only in this embedder's space", async () => {
    const client = fakeClient();
    const store = await HydraDbMemoryStore.open({ client, embedder: EMBEDDER, lexical: null });
    await store.vectorSearch({ text: "hello", recordIds: ["keep-1", "keep-2"] });
    const lookup = client.ran.find((entry) => entry.statement.includes("v.vec AS vec"));
    expect(lookup?.statement).toContain("r.rid IN $ids");
    expect(lookup?.parameters.ids).toEqual(["keep-1", "keep-2"]);
    expect(lookup?.parameters.space).toBe(EMBEDDER.id);
  });

  it("restores the admitted order the traversal did not preserve", async () => {
    const client = fakeClient([
      [
        "v.vec AS vec",
        {
          fields: ["rid", "vec"],
          values: [
            ["keep-2", "[2]"],
            ["keep-1", "[1]"],
          ],
        },
      ],
    ]);
    const store = await HydraDbMemoryStore.open({ client, embedder: EMBEDDER, lexical: null });
    const answer = await store.vectorSearch({ text: "hello", recordIds: ["keep-1", "keep-2"] });
    expect(answer?.matches.map((match) => match.id)).toEqual(["keep-1", "keep-2"]);
  });

  it("declines the vector leg with no admitted ids rather than serving everything", async () => {
    const store = await HydraDbMemoryStore.open({
      client: fakeClient(),
      embedder: EMBEDDER,
      lexical: null,
    });
    expect(await store.vectorSearch({ text: "hello", recordIds: [] })).toBeUndefined();
  });

  it("declares itself exact-only — there is no ANN mode to advertise", async () => {
    const store = await HydraDbMemoryStore.open({
      client: fakeClient(),
      embedder: null,
      lexical: null,
    });
    expect(store.describe().retrievalMode).toBe("exact");
  });

  it("surfaces a named error when the client rejects a statement, and does not fall back", async () => {
    const client: HydraDbQueryClient = {
      async run(): Promise<HydraDbRows> {
        throw new HydraDbQueryError(
          "hydradb POST /v1/graphs/default/query: OpenCypher parse error",
        );
      },
    };
    await expect(
      HydraDbMemoryStore.open({ client, embedder: null, lexical: null }),
    ).rejects.toBeInstanceOf(HydraDbQueryError);
  });
});

describe("createHydraDbQueryClient", () => {
  it("POSTs to the graph path with a bearer header and a body that carries cell_id", async () => {
    let seen: { url?: string; init?: RequestInit } = {};
    const client = createHydraDbQueryClient({
      url: "http://host:8443/",
      token: "secret-token",
      graphId: "graph two",
      cellId: "cell-0",
      fetch: (async (url: string, init: RequestInit) => {
        seen = { url, init };
        return new Response(
          JSON.stringify({
            columns: ["id"],
            rows: [[{ type: "vertex_id", value: 7 }]],
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });
    expect(await client.run("RETURN 1 AS id", { a: 2 })).toEqual({ fields: ["id"], values: [[7]] });
    expect(seen.url).toBe("http://host:8443/v1/graphs/graph%20two/query");
    expect(JSON.parse(String(seen.init?.body))).toEqual({
      cell_id: "cell-0",
      query: "RETURN 1 AS id",
      parameters: { a: 2 },
    });
    expect((seen.init?.headers as Record<string, string>).authorization).toBe(
      "Bearer secret-token",
    );
  });

  it("sends X-Graph-Namespace only when a namespace is configured", async () => {
    const headersOf = async (namespace?: string): Promise<Record<string, string>> => {
      let seen: Record<string, string> = {};
      const client = createHydraDbQueryClient({
        ...(namespace !== undefined ? { namespace } : {}),
        fetch: (async (_url: string, init: RequestInit) => {
          seen = init.headers as Record<string, string>;
          return new Response(JSON.stringify({ columns: [], rows: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });
      await client.run("RETURN 1");
      return seen;
    };
    expect((await headersOf()).hasOwnProperty("x-graph-namespace")).toBe(false);
    expect((await headersOf("ns-a"))["x-graph-namespace"]).toBe("ns-a");
  });

  it("decodes a vertex_id cell and a null cell with no value key", async () => {
    const client = createHydraDbQueryClient({
      fetch: (async () =>
        new Response(
          JSON.stringify({
            columns: ["id", "missing"],
            rows: [[{ type: "vertex_id", value: 42 }, { type: "null" }]],
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    expect(await client.run("RETURN 1")).toEqual({
      fields: ["id", "missing"],
      values: [[42, null]],
    });
  });

  it("throws a named error that includes the server's message", async () => {
    const client = createHydraDbQueryClient({
      fetch: (async () =>
        new Response(
          JSON.stringify({
            error: { code: "invalid_request", message: "OpenCypher parse error: Invalid input" },
          }),
          { status: 400 },
        )) as unknown as typeof fetch,
    });
    await expect(client.run("THIS IS NOT CYPHER")).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof HydraDbQueryError &&
        error.message.includes("OpenCypher parse error: Invalid input")
      );
    });
  });

  it("throws a named error when the server is unreachable", async () => {
    const client = createHydraDbQueryClient({
      fetch: (async () => {
        throw new Error("connect ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    await expect(client.run("RETURN 1")).rejects.toSatisfy((error: unknown) => {
      return error instanceof HydraDbQueryError && error.message.includes("ECONNREFUSED");
    });
  });
});
