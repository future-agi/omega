import { describe, expect, it, vi } from "vitest";
import type { Doc, VectorStore } from "./vector-store.js";
import type { FilterExpr } from "./self-query-retriever.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";

// Resolve modules at test time: each missing behaviour must fail its own named case, not collection.
const filtersPath = "./metadata-filters.js";
const loadFilters = () => import(filtersPath) as Promise<typeof import("./metadata-filters.js")>;
const pgPath = "./pgvector-store.js";
const loadPg = () => import(pgPath) as Promise<typeof import("./pgvector-store.js")>;
const qdrantPath = "./qdrant-vector-store.js";
const loadQdrant = () => import(qdrantPath) as Promise<typeof import("./qdrant-vector-store.js")>;
const storePath = "./vector-store.js";
const loadStore = () => import(storePath) as Promise<typeof import("./vector-store.js")>;
const selfQueryPath = "./self-query-retriever.js";
const loadSelfQuery = () => import(selfQueryPath) as Promise<typeof import("./self-query-retriever.js")>;

type Embedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;
const embedder = (...vector: number[]): Embedder => ({ dimensions: vector.length, embedBatch: async (texts) => texts.map(() => vector) });

const fixture: Doc[] = [
  { id: "a", pageContent: "alpha", metadata: { year: 1999, genre: "drama", tag: "x" } },
  { id: "b", pageContent: "beta", metadata: { year: 2005, genre: "scifi", tag: "y" } },
  { id: "c", pageContent: "gamma", metadata: { year: 2010, genre: "scifi", tag: "x", flag: true } },
  { id: "d", pageContent: "delta", metadata: { year: 2020, genre: "comedy", flag: false } },
  { id: "e", pageContent: "epsilon", metadata: {} },
  { id: "f", pageContent: "zeta", metadata: { year: "2010", genre: 7, tag: ["x"] } },
  { id: "g", pageContent: "eta", metadata: { year: 2010, genre: "scifi comedy", note: null } },
  { id: "h", pageContent: "theta", metadata: { year: 2030.5, genre: "Zeta" } }
];
const leaf = (op: string, attribute: string, value: unknown) => ({ op, attribute, value }) as FilterExpr;
const ids = (docs: Doc[]) => docs.map((d) => d.id);
const matching = async (expr: FilterExpr) => {
  const { compileFilterPredicate } = await loadFilters();
  const keep = compileFilterPredicate(expr);
  return fixture.filter((d) => keep(d)).map((d) => d.id);
};

const battery: [string, FilterExpr][] = [
  ["range", { op: "and", args: [leaf("gt", "year", 2000), leaf("lte", "year", 2020)] }],
  ["in", leaf("in", "genre", ["scifi", "drama"])],
  ["nin", leaf("nin", "genre", ["scifi", "drama"])],
  ["ne", leaf("ne", "genre", "scifi")],
  ["or of eq", { op: "or", args: [leaf("eq", "genre", "drama"), leaf("eq", "year", 2020)] }],
  ["not eq", { op: "not", arg: leaf("eq", "genre", "scifi") }],
  ["not or", { op: "not", arg: { op: "or", args: [leaf("lt", "year", 2006), leaf("eq", "tag", "x")] } }],
  ["contains", leaf("contains", "genre", "sci")],
  ["string order", leaf("gte", "genre", "scifi")],
  ["float and null", { op: "or", args: [leaf("eq", "year", 2030.5), leaf("in", "note", [null])] }],
  ["boolean", { op: "and", args: [leaf("eq", "flag", true), leaf("nin", "year", [1999])] }]
];

describe("metadata filters", () => {
  it("gt and lte make a range on numeric metadata", async () => {
    expect(await matching({ op: "and", args: [leaf("gt", "year", 2000), leaf("lte", "year", 2020)] })).toEqual(["b", "c", "d", "g"]);
    expect(await matching(leaf("gte", "year", 2010))).toEqual(["c", "d", "g", "h"]);
    expect(await matching(leaf("lt", "year", 2010))).toEqual(["a", "b"]);
  });

  it("in and nin lists", async () => {
    expect(await matching(leaf("in", "genre", ["scifi", "drama"]))).toEqual(["a", "b", "c"]);
    expect(await matching(leaf("nin", "genre", ["scifi", "drama"]))).toEqual(["d", "f", "g", "h"]);
    expect(await matching(leaf("in", "genre", []))).toEqual([]);
    expect(await matching(leaf("in", "note", [null]))).toEqual(["g"]);
    expect(await matching(leaf("contains", "genre", "sci"))).toEqual(["b", "c", "g"]);
  });

  it("or of two eq, and not negates", async () => {
    expect(await matching({ op: "or", args: [leaf("eq", "genre", "drama"), leaf("eq", "genre", "comedy")] })).toEqual(["a", "d"]);
    expect(await matching({ op: "not", arg: leaf("eq", "genre", "scifi") })).toEqual(["a", "d", "e", "f", "g", "h"]);
    expect(await matching({ op: "not", arg: { op: "not", arg: leaf("eq", "genre", "scifi") } })).toEqual(["b", "c"]);
  });

  it("a filter deeper than the limit, too many nodes or an over-long in-list throws invalid_filter without the value", async () => {
    const { validateFilterExpr, compileFilterPredicate, MetadataFilterError, METADATA_FILTER_LIMITS } = await loadFilters();
    expect(METADATA_FILTER_LIMITS).toMatchObject({ maxDepth: 8, maxNodes: 64, maxListValues: 256 });
    const secret = "SECRET-VALUE-9f2";
    let deep: unknown = leaf("eq", "genre", secret);
    for (let i = 0; i < 8; i += 1) deep = { op: "not", arg: deep };
    const wide = { op: "and", args: Array.from({ length: 65 }, () => leaf("eq", "genre", secret)) };
    const longList = leaf("in", "genre", Array.from({ length: 257 }, (_, i) => `${secret}${i}`));
    for (const bad of [deep, wide, longList]) {
      let caught: unknown;
      try { validateFilterExpr(bad); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(MetadataFilterError);
      const error = caught as InstanceType<typeof MetadataFilterError>;
      expect(error.code).toBe("invalid_filter");
      expect(`${error.message} ${JSON.stringify(error)} ${error.stack ?? ""}`).not.toContain(secret);
      expect(() => compileFilterPredicate(bad)).toThrow(MetadataFilterError);
    }
    let atLimit: unknown = leaf("eq", "genre", "scifi");
    for (let i = 0; i < 7; i += 1) atLimit = { op: "not", arg: atLimit };
    expect(() => validateFilterExpr(atLimit)).not.toThrow();
    expect(() => validateFilterExpr(leaf("in", "genre", Array.from({ length: 256 }, (_, i) => i)))).not.toThrow();
    expect(() => validateFilterExpr(leaf("eq", "genre", { nested: secret }))).toThrow(MetadataFilterError);
    expect(() => validateFilterExpr(leaf("eq", "genre", Number.NaN))).toThrow(MetadataFilterError);
    expect(() => validateFilterExpr({ op: "and", args: [] })).toThrow(MetadataFilterError);
    const inherited = Object.create({ op: "eq", attribute: "genre", value: "scifi" }) as unknown;
    expect(() => validateFilterExpr(inherited)).toThrow(MetadataFilterError);
  });

  it("an unsafe key is refused before any query", async () => {
    const { toPgVectorWhere, toQdrantFilter, compileFilterPredicate, MetadataFilterError } = await loadFilters();
    const { PgVectorStore } = await loadPg();
    const { QdrantVectorStore } = await loadQdrant();
    const keys = ["", "a b", "a;DROP TABLE x", "it's", "ключ", "a/b", "a[0]", "x".repeat(129), "a\nb"];
    const queries: string[] = [];
    const client = { async query(text: string) { queries.push(text); return { rows: [] }; } };
    const requests: string[] = [];
    const fetch = (async (input: string | URL | Request) => { requests.push(String(input)); return new Response("{}"); }) as typeof globalThis.fetch;
    const pg = new PgVectorStore({ client, embedder: embedder(1, 0) });
    const qdrant = new QdrantVectorStore({ url: "http://qdrant.test:6333", collectionName: "docs", embedder: embedder(1, 0), fetch });
    for (const key of keys) {
      const expr = leaf("eq", key, "scifi");
      expect(() => toPgVectorWhere(expr, "metadata")).toThrow(MetadataFilterError);
      expect(() => toQdrantFilter(expr)).toThrow(MetadataFilterError);
      expect(() => compileFilterPredicate(expr)).toThrow(MetadataFilterError);
      await expect(pg.similaritySearch("q", 2, { where: expr })).rejects.toThrow(MetadataFilterError);
      await expect(qdrant.similaritySearch("q", 2, { where: expr })).rejects.toThrow(MetadataFilterError);
    }
    expect(queries).toEqual([]);
    expect(requests).toEqual([]);
    expect(() => toPgVectorWhere(leaf("eq", "year", 1), "metadata; DROP TABLE x")).toThrow();
    expect(() => toPgVectorWhere(leaf("eq", "year", 1), "")).toThrow();
  }, 60_000);

  it("pgvector translation emits parameterised SQL with no inlined values", async () => {
    const { toPgVectorWhere } = await loadFilters();
    const hostile = "O'Brien'; DROP TABLE docs; --";
    const expr: FilterExpr = { op: "and", args: [
      leaf("gt", "year", 2000), leaf("in", "genre", ["scifi", "drama"]), leaf("contains", "title", hostile),
      { op: "not", arg: leaf("ne", "tag", "x") }, leaf("lte", "name", "m"), leaf("eq", "flag", true)
    ] };
    const { sql, params } = toPgVectorWhere(expr, "metadata");
    for (const text of ["2000", "scifi", "drama", "DROP", "O'Brien", "title", "genre", "year", "tag", "flag", "true"]) expect(sql).not.toContain(text);
    expect(sql).toContain('"metadata"');
    expect(sql).toContain("= ANY($");
    expect(sql).toContain("jsonb_typeof");
    const used = [...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
    expect(new Set(used)).toEqual(new Set(Array.from({ length: params.length }, (_, i) => i + 1)));
    expect(params).toEqual(expect.arrayContaining(["year", "genre", "title", hostile, 2000, ["\"scifi\"", "\"drama\""]]));
    expect(params.every((p) => ["string", "number"].includes(typeof p) || Array.isArray(p))).toBe(true);
    const shifted = toPgVectorWhere(leaf("eq", "year", 5), "metadata", 7);
    expect(shifted.sql).toContain("$7");
    expect(shifted.sql).not.toContain("$1");
    expect(shifted.params).toHaveLength(2);
  });

  it("string ordering reaches pgvector only as a type check, so SQL code-point order cannot drop a row JavaScript keeps", async () => {
    const { toPgVectorWhere, compileFilterPredicate } = await loadFilters();
    // JavaScript compares UTF-16 code units, so an astral character sorts below U+FFFF; SQL "C" order disagrees.
    const astral = { metadata: { name: "\u{1F600}" } };
    expect(compileFilterPredicate(leaf("lt", "name", "\uFFFF"))(astral)).toBe(true);
    expect(toPgVectorWhere(leaf("lt", "name", "\uFFFF"), "metadata")).toEqual({
      sql: `COALESCE((jsonb_typeof("metadata" -> $1::text) = 'string'), FALSE)`, params: ["name"]
    });
    // Under not, the leaf is FALSE so the negation stays a superset, and no parameter is left unused.
    expect(toPgVectorWhere({ op: "not", arg: leaf("gte", "name", "m") }, "metadata")).toEqual({ sql: "(NOT FALSE)", params: [] });
    const mixed = toPgVectorWhere({ op: "not", arg: { op: "and", args: [leaf("lt", "name", "m"), leaf("eq", "year", 1)] } }, "metadata", 3);
    expect(mixed.sql).not.toContain("COLLATE");
    expect(mixed.sql).toContain("FALSE AND");
    expect(mixed.params).toEqual(["year", "1"]);
    expect([...mixed.sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]))).toEqual([3, 4]);
  });

  it("qdrant translation uses range, match.any and must_not", async () => {
    const { toQdrantFilter } = await loadFilters();
    const expr: FilterExpr = { op: "and", args: [
      leaf("gt", "year", 2000), leaf("lte", "year", 2020), leaf("in", "genre", ["a", "b"]),
      leaf("nin", "tag", ["x"]), leaf("ne", "genre", "q")
    ] };
    expect(toQdrantFilter(expr)).toEqual({ must: [
      { key: "metadata.year", range: { gt: 2000 } },
      { key: "metadata.year", range: { lte: 2020 } },
      { key: "metadata.genre", match: { any: ["a", "b"] } },
      { key: "metadata.tag", match: { except: ["x"] } },
      { must_not: [{ key: "metadata.genre", match: { value: "q" } }] }
    ] });
    expect(toQdrantFilter({ op: "or", args: [leaf("eq", "genre", "a"), leaf("eq", "year", 3)] })).toEqual({ should: [
      { key: "metadata.genre", match: { value: "a" } }, { key: "metadata.year", match: { value: 3 } }
    ] });
    // Parts Qdrant cannot express narrow nothing instead of widening or excluding matches.
    expect(toQdrantFilter(leaf("contains", "genre", "sci"))).toEqual({});
    expect(toQdrantFilter(leaf("eq", "a.b", 1))).toEqual({});
  });

  describe("against fake backends", () => {
    // Reference semantics for a pushed-down filter, written independently of the translators.
    const reference = (expr: FilterExpr, metadata: Record<string, unknown>): boolean => {
      if (expr.op === "and") return expr.args.every((a) => reference(a, metadata));
      if (expr.op === "or") return expr.args.some((a) => reference(a, metadata));
      if (expr.op === "not") return !reference(expr.arg, metadata);
      const actual = metadata[expr.attribute];
      const scalar = typeof actual === "string" || typeof actual === "number" || typeof actual === "boolean";
      const v = expr.value;
      switch (expr.op) {
        case "eq": return actual !== undefined && actual === v;
        case "ne": return scalar && actual !== v;
        case "in": return (scalar || actual === null) && (v as unknown[]).includes(actual);
        case "nin": return scalar && !(v as unknown[]).includes(actual);
        case "contains": return typeof actual === "string" && actual.includes(v as string);
        default: {
          if (typeof actual !== typeof v || (typeof actual !== "string" && typeof actual !== "number")) return false;
          const a = actual as string | number, b = v as string | number;
          return expr.op === "gt" ? a > b : expr.op === "gte" ? a >= b : expr.op === "lt" ? a < b : a <= b;
        }
      }
    };

    // Evaluates Qdrant filter JSON on a payload: the semantics the REST API documents.
    const qdrantHolds = (filter: Record<string, unknown>, payload: { docId?: string; metadata: Record<string, unknown> }): boolean => {
      const list = (name: string) => (filter[name] as Record<string, unknown>[] | undefined);
      const one = (c: Record<string, unknown>): boolean => {
        if ("must" in c || "should" in c || "must_not" in c) return qdrantHolds(c, payload);
        const is = (c.is_empty ?? c.is_null) as { key: string } | undefined;
        const key = (is?.key ?? c.key) as string;
        const raw = key === "docId" ? payload.docId : payload.metadata[key.replace("metadata.", "")];
        const values = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
        if ("is_empty" in c) return raw === undefined || raw === null || (Array.isArray(raw) && raw.length === 0);
        if ("is_null" in c) return raw === null;
        const match = c.match as { value?: unknown; any?: unknown[]; except?: unknown[] } | undefined;
        if (match?.value !== undefined) return values.includes(match.value);
        if (match?.any !== undefined) return values.some((x) => match.any!.includes(x));
        if (match?.except !== undefined) return values.some((x) => x !== null && !match.except!.includes(x));
        const range = c.range as { gt?: number; gte?: number; lt?: number; lte?: number } | undefined;
        if (range !== undefined) {
          return values.some((x) => typeof x === "number" && (range.gt === undefined || x > range.gt) && (range.gte === undefined || x >= range.gte)
            && (range.lt === undefined || x < range.lt) && (range.lte === undefined || x <= range.lte));
        }
        return false;
      };
      return (list("must") ?? []).every(one) && (list("should") === undefined || list("should")!.length === 0 || list("should")!.some(one))
        && !(list("must_not") ?? []).some(one);
    };

    async function pgStore(serverFilters: boolean) {
      const { PgVectorStore } = await loadPg();
      const calls: { text: string; values: unknown[] }[] = [];
      let wanted: FilterExpr | undefined;
      const client = {
        async query(text: string, values: unknown[] = []) {
          calls.push({ text, values: structuredClone(values) });
          if (!/^\s*(?:select|with)\b/i.test(text)) return { rows: [] };
          const match = /\blimit\s+\$(\d+)(?:\s+offset\s+\$(\d+))?\s*;?\s*$/i.exec(text)!;
          const limit = Number(values[Number(match[1]) - 1]), offset = match[2] ? Number(values[Number(match[2]) - 1]) : 0;
          const pushed = /"metadata" -> \$/.test(text);
          const rows = fixture.filter((d) => !serverFilters || !pushed || (wanted !== undefined && reference(wanted, d.metadata)));
          return { rows: rows.slice(offset, offset + limit).map((d, i) => ({ id: d.id, content: d.pageContent, metadata: d.metadata, score: 0.9 - i / 100 })) };
        }
      };
      const store: VectorStore = new PgVectorStore({ client, embedder: embedder(1, 0) });
      return { store, calls, want: (expr: FilterExpr) => { wanted = expr; } };
    }

    async function qdrantStore(serverFilters: boolean) {
      const { QdrantVectorStore, qdrantDocumentPointId } = await loadQdrant();
      const calls: Record<string, unknown>[] = [];
      const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { limit: number; offset?: number; filter: Record<string, unknown> };
        calls.push(body);
        const hits = fixture.filter((d) => !serverFilters || qdrantHolds(body.filter, { docId: d.id, metadata: d.metadata }));
        const page = hits.slice(body.offset ?? 0, (body.offset ?? 0) + body.limit);
        const result = page.map((d, i) => ({ id: qdrantDocumentPointId(d.id!), score: 0.9 - i / 100, payload: { pageContent: d.pageContent, metadata: d.metadata, docId: d.id } }));
        return new Response(JSON.stringify({ result, status: "ok", time: 0 }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof globalThis.fetch;
      const store: VectorStore = new QdrantVectorStore({ url: "http://qdrant.test:6333", collectionName: "docs", embedder: embedder(1, 0), fetch, createCollection: false });
      return { store, calls };
    }

    it("pushed-down results equal the local predicate results on the fixture set, for pgvector and qdrant fakes", async () => {
      const pg = await pgStore(true);
      const qdrant = await qdrantStore(true);
      for (const [name, expr] of battery) {
        const expected = await matching(expr);
        pg.want(expr);
        expect(ids(await pg.store.similaritySearch("q", 100, { where: expr })), `pgvector ${name}`).toEqual(expected);
        expect(ids(await qdrant.store.similaritySearch("q", 100, { where: expr })), `qdrant ${name}`).toEqual(expected);
      }
      // The expression travelled to the database instead of being applied only after the fetch.
      const searches = pg.calls.filter((c) => /^\s*(?:select|with)\b/i.test(c.text));
      expect(searches.every((c) => /"metadata" -> \$/.test(c.text))).toBe(true);
      expect(pg.calls.some((c) => c.values.includes("year"))).toBe(true);
      expect(qdrant.calls.some((c) => JSON.stringify(c.filter).includes('"range"'))).toBe(true);
      expect(qdrant.calls.every((c) => JSON.stringify(c.filter).includes("is_empty"))).toBe(true);
    });

    it("a store that ignores part of the pushed-down filter cannot widen results: every hit is rechecked", async () => {
      const pg = await pgStore(false);
      const qdrant = await qdrantStore(false);
      for (const [name, expr] of battery) {
        const expected = await matching(expr);
        expect(expected.length).toBeLessThan(fixture.length);
        expect(ids(await pg.store.similaritySearch("q", 100, { where: expr })), `pgvector ${name}`).toEqual(expected);
        expect(ids(await qdrant.store.similaritySearch("q", 100, { where: expr })), `qdrant ${name}`).toEqual(expected);
      }
    });
  });

  it("equality Records and predicate filters behave as before", async () => {
    const { InMemoryVectorStore } = await loadStore();
    const memory: VectorStore = new InMemoryVectorStore({ embedder: embedder(1, 0) });
    await memory.addDocuments([...fixture, { id: "w", pageContent: "named where", metadata: { where: "x" } }]);
    expect(ids(await memory.similaritySearch("q", 20, { genre: "scifi" }))).toEqual(["b", "c"]);
    expect(ids(await memory.similaritySearch("q", 20, (d) => d.metadata.year === 2010))).toEqual(["c", "g"]);
    expect(ids(await memory.similaritySearch("q", 20, { where: "x" }))).toEqual(["w"]);
    expect(ids(await memory.similaritySearch("q", 20, { where: leaf("gt", "year", 2000) }))).toEqual(["b", "c", "d", "g", "h"]);
    expect(ids(await memory.similaritySearch("q", 20, { where: { op: "in", attribute: "genre", value: ["comedy", "drama"] } }))).toEqual(["a", "d"]);

    const pg = await (async () => {
      const { PgVectorStore } = await loadPg();
      const calls: { text: string; values: unknown[] }[] = [];
      const client = { async query(text: string, values: unknown[] = []) { calls.push({ text, values }); return { rows: [] }; } };
      return { store: new PgVectorStore({ client, embedder: embedder(1, 0) }), calls };
    })();
    await pg.store.similaritySearch("q", 2, { genre: "scifi" });
    const equality = pg.calls.find((c) => c.text.includes("@>"))!;
    expect(equality.values).toContain(JSON.stringify({ genre: "scifi" }));
    await pg.store.similaritySearch("q", 2, { where: "x" });
    expect(pg.calls.filter((c) => c.values.includes(JSON.stringify({ where: "x" })))).toHaveLength(1);

    const { QdrantVectorStore } = await loadQdrant();
    const bodies: { filter: unknown }[] = [];
    const fetch = (async (_i: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as { filter: unknown });
      return new Response(JSON.stringify({ result: [], status: "ok", time: 0 }), { status: 200 });
    }) as typeof globalThis.fetch;
    const qdrant = new QdrantVectorStore({ url: "http://qdrant.test:6333", collectionName: "docs", embedder: embedder(1, 0), fetch, createCollection: false });
    await qdrant.similaritySearch("q", 2, { lang: "en" });
    expect(bodies[0]!.filter).toEqual({ must: [{ key: "metadata.lang", match: { value: "en" } }], must_not: [{ is_empty: { key: "docId" } }] });
  });

  it("the self-query retriever still accepts its FilterExpr and returns the same results", async () => {
    const { createSelfQueryRetriever } = await loadSelfQuery();
    const { InMemoryVectorStore } = await loadStore();
    const store = new InMemoryVectorStore({ embedder: embedder(1, 0) });
    await store.addDocuments(fixture);
    const filter: FilterExpr = { op: "and", args: [
      { op: "gt", attribute: "year", value: 2000 },
      { op: "or", args: [{ op: "eq", attribute: "genre", value: "scifi" }, { op: "in", attribute: "genre", value: ["comedy"] }] },
      { op: "not", arg: { op: "contains", attribute: "genre", value: "scifi comedy" } }
    ] };
    const generate = vi.fn(async (_request: ModelRequest): Promise<ModelResponse> => ({ content: JSON.stringify({ query: "films", filter }) }));
    const provider: ModelProvider = { id: "fake", supports: ["text"], generate };
    const retriever = createSelfQueryRetriever({
      vectorStore: store, provider, documentContents: "Films",
      attributes: [{ name: "year", description: "Year", type: "number" }, { name: "genre", description: "Genre", type: "string" }]
    });
    expect((await retriever.plan("films")).filter).toEqual(filter);
    expect(ids(await retriever.invoke("films"))).toEqual(["b", "c", "d"]);
    expect(ids(await store.similaritySearch("films", 10, { where: filter }))).toEqual(["b", "c", "d"]);
  });

  it("MetadataFilterError and the translators are exported from the package root", async () => {
    const root = { ...(await import("./index.js")) };
    expect(typeof root.MetadataFilterError).toBe("function");
    expect(typeof root.validateFilterExpr).toBe("function");
    expect(typeof root.compileFilterPredicate).toBe("function");
    expect(typeof root.toPgVectorWhere).toBe("function");
    expect(typeof root.toQdrantFilter).toBe("function");
    expect(root.METADATA_FILTER_LIMITS).toMatchObject({ maxDepth: 8, maxNodes: 64, maxListValues: 256 });
    expect(() => root.validateFilterExpr({ op: "eq", attribute: "bad key", value: 1 })).toThrow(root.MetadataFilterError);
  }, 60_000);
});
