// how-to/retrieval/qdrant-vector-store: the steps against a stand-in for Qdrant's REST API and for
// OpenAI's embeddings endpoint, both behind one recorded fetch. Install it before the store and the
// embedder are built: each keeps the fetch it was built with.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { markTestFetch } from "@omega/core/testing";
import { conceptVector } from "../../memory/embeddings/embeddings-stand-in.ts";
import { addHandbook, main, openApproximateStore, openStore, searchFinance, searchTeams } from "./qdrant-vector-store.ts";

type Point = { id: string; vector: number[]; payload: { metadata: Record<string, unknown>; docId?: string } };
type Sent = { method: string; path: string; body: Record<string, unknown> };
const QDRANT = "http://127.0.0.1:6333";

function unit(v: number[]): number[] {
  const norm = Math.hypot(...v);
  return norm ? v.map((x) => x / norm) : v;
}

type Condition = { key?: string; match?: { value?: unknown; any?: unknown[] }; is_empty?: { key: string } } & Filter;
type Filter = { must?: Condition[]; should?: Condition[]; must_not?: Condition[] };

// The part of Qdrant's filter semantics these steps send: nested must, should and must_not.
function holds(filter: Filter | undefined, payload: Record<string, unknown>): boolean {
  const one = (c: Condition): boolean => {
    if (c.must || c.should || c.must_not) return holds(c, payload);
    if (c.is_empty) return payload[c.is_empty.key] === undefined;
    const value = (payload.metadata as Record<string, unknown>)[String(c.key).replace(/^metadata\./, "")];
    if (c.match?.any) return c.match.any.includes(value);
    return value === c.match?.value;
  };
  return (filter?.must ?? []).every(one) && (!filter?.should?.length || filter.should.some(one)) && !(filter?.must_not ?? []).some(one);
}

function standIn(t: TestContext) {
  const sent: Sent[] = [];
  const points = new Map<string, Point>();
  const original = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (url.origin === "https://api.openai.com") {
      const texts = body.input as string[];
      const data = texts.map((text, index) => ({ object: "embedding", index, embedding: conceptVector(text, 1536) }));
      return Response.json({ object: "list", data, model: body.model });
    }
    assert.equal(url.origin, QDRANT);
    sent.push({ method: String(init?.method), path: url.pathname + url.search, body });
    if (url.pathname.endsWith("/points/search")) {
      const query = unit(body.vector as number[]);
      const ranked = [...points.values()]
        .filter((p) => holds(body.filter as Filter | undefined, p.payload))
        .map((p) => ({ ...p, score: unit(p.vector).reduce((s, x, i) => s + x * query[i]!, 0) }))
        .sort((a, b) => b.score - a.score);
      const offset = (body.offset as number | undefined) ?? 0;
      const page = ranked.slice(offset, offset + (body.limit as number));
      return Response.json({ result: page.map(({ id, score, payload, vector }) => ({
        id, version: 0, score, payload, ...(body.with_vector ? { vector } : {})
      })), status: "ok", time: 0 });
    }
    if (url.pathname.endsWith("/points")) for (const p of body.points as Point[]) points.set(p.id, p);
    return Response.json({ result: true, status: "ok", time: 0 });
  }) as typeof fetch);
  t.after(() => { globalThis.fetch = original; });
  return { sent, points };
}

test("step 1: the store creates the collection with the embedder's length on first use", async (t) => {
  const { sent } = standIn(t);
  await addHandbook(openStore(QDRANT, "placeholder-key"));
  assert.deepEqual(sent[0], { method: "PUT", path: "/collections/handbook", body: { vectors: { size: 1536, distance: "Cosine" } } });
});

test("step 2: each document becomes one point that keeps its id, text and metadata", async (t) => {
  const { sent, points } = standIn(t);
  assert.deepEqual(await addHandbook(openStore(QDRANT, "placeholder-key")), ["expenses", "invoices", "deploys"]);
  assert.equal(sent[1]?.path, "/collections/handbook/points?wait=true");
  const payloads = [...points.values()].map((p) => p.payload);
  assert.deepEqual(payloads.map((p) => (p as { docId?: string }).docId), ["expenses", "invoices", "deploys"]);
});

test("step 3: the filter goes to Qdrant and the search is exact", async (t) => {
  const { sent } = standIn(t);
  t.mock.method(console, "log", () => {});
  const store = openStore(QDRANT, "placeholder-key");
  await addHandbook(store);
  const hits = await searchFinance(store);
  assert.deepEqual(hits.map(([doc]) => doc.id), ["expenses"]);
  const search = sent.at(-1)!;
  assert.deepEqual(search.body.filter, {
    must: [{ key: "metadata.team", match: { value: "finance" } }],
    must_not: [{ is_empty: { key: "docId" } }]
  });
  assert.deepEqual(search.body.params, { exact: true });
});

test("step 4: exact: false sends an approximate search with hnsw_ef", async (t) => {
  const { sent } = standIn(t);
  await openApproximateStore(QDRANT).similaritySearch("Who approves spending?");
  assert.deepEqual(sent.at(-1)?.body.params, { exact: false, hnsw_ef: 128 });
});

test("step 5: an operator filter goes to Qdrant as match.any and keeps only the listed teams", async (t) => {
  const { sent } = standIn(t);
  const store = openStore(QDRANT, "placeholder-key");
  await addHandbook(store);
  const hits = await searchTeams(store);
  assert.deepEqual(hits.map((doc) => doc.id).sort(), ["expenses", "invoices"]);
  assert.deepEqual(sent.at(-1)!.body.filter, {
    must: [{ must: [{ key: "metadata.team", match: { any: ["finance", "legal"] } }] }],
    must_not: [{ is_empty: { key: "docId" } }]
  });
});

test("check that it works: the finance rule about approval comes back first", async (t) => {
  standIn(t);
  const log = t.mock.method(console, "log", () => {});
  const hits = await main(QDRANT);
  assert.equal(hits[0]?.[0].id, "expenses");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["1.00 expenses: Expenses over 500 USD need approval."]]);
});
