// The Qdrant example runs against an in-process stand-in for the Qdrant REST endpoints the store
// uses (qdrant-server.ts). The store's real fetch client builds every request; `serve` routes the
// default URL, http://127.0.0.1:6333, to the stand-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, QdrantMemoryStore, qdrantPointId } from "@omega/memory";
import { main } from "./qdrant.ts";
import { main as output } from "./qdrant-output.ts";
import { http, liveSkip, printedBy } from "./live-server.ts";
import { createQdrantStandIn } from "./qdrant-server.ts";
import { withServed } from "./wire.ts";

const URL_DEFAULT = "http://127.0.0.1:6333";
const PRINTED = ["11.90 Invoices above 50,000 USD need a second signature."];
const LIVE_URL = process.env.OMEGA_TEST_QDRANT_URL;

test("the example creates two collections and recalls the invoice rule", async (t) => {
  t.mock.method(console, "log", () => {});
  const qdrant = createQdrantStandIn();
  const { result: hits, calls } = await withServed(URL_DEFAULT, (m, p, b) => qdrant.handle(m, p, b), () => main());
  assert.deepEqual(hits.map((hit) => hit.record.content), ["Invoices above 50,000 USD need a second signature."]);
  const creates = calls.filter((call) => call.method === "PUT" && /^\/collections\/[^/]+$/.test(call.path));
  assert.deepEqual(creates.map((call) => [call.path, call.body]), [
    ["/collections/omega_memory_records", { vectors: {} }],
    ["/collections/omega_memory_vectors", { vectors: {} }]
  ]);
  const points = [...qdrant.collections.get("omega_memory_records")!.points.values()];
  assert.equal(points.length, 2);
  for (const point of points) {
    const id = String(point.payload.id);
    assert.equal(point.id, qdrantPointId(id), "the point id is the record id folded into a UUID");
    const text = String(point.payload.record);
    assert.equal(text, JSON.stringify(JSON.parse(text)), "the record rides as its exact JSON text");
    assert.deepEqual(point.vector, {}, "record points carry an empty named-vector map");
  }
});

test("a reopened store continues the insertion order", async (t) => {
  t.mock.method(console, "log", () => {});
  const qdrant = createQdrantStandIn();
  await withServed(URL_DEFAULT, (m, p, b) => qdrant.handle(m, p, b), async () => {
    await main();
    const reopened = await QdrantMemoryStore.open({ qdrant: { url: URL_DEFAULT } });
    await reopened.put({ scope: "global", content: "Third.", tags: [], importance: 0.5 });
  });
  const seqs = [...qdrant.collections.get("omega_memory_records")!.points.values()].map((point) => point.payload.seq).sort();
  assert.deepEqual(seqs, [1, 2, 3]);
});

test("scores match the in-process store for the same records and query", async (t) => {
  t.mock.method(console, "log", () => {});
  const qdrant = createQdrantStandIn();
  const { result: hits } = await withServed(URL_DEFAULT, (m, p, b) => qdrant.handle(m, p, b), () => main());
  const local = new InMemoryMemoryStore();
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.9, content: "Invoices above 50,000 USD need a second signature." });
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.4, content: "The espresso machine is descaled every March." });
  const expected = await local.search({ text: "Which invoices need a second signature?", scopes: ["workspace"], workspaceId: "acme" });
  assert.deepEqual(hits.map((hit) => [hit.score.toFixed(2), hit.reason]), expected.map((hit) => [hit.score.toFixed(2), hit.reason]));
});

test("what the store declares", async () => {
  const qdrant = createQdrantStandIn();
  const { result: described } = await withServed(URL_DEFAULT, (m, p, b) => qdrant.handle(m, p, b), async () =>
    (await QdrantMemoryStore.open({ qdrant: { url: URL_DEFAULT } })).describe()
  );
  assert.equal(described.retrievalMode, "exact");
  assert.equal(described.capabilities.vectorSearch, true);
  assert.equal(described.capabilities.operationLog, false);
  assert.equal(described.capabilities.sharedBlocks, false);
  assert.equal(described.capabilities.versionedSnapshots, false);
});

test("the output script prints the ranked hit", async (t) => {
  const { lines } = await printedBy(t, () => output());
  assert.deepEqual(lines, PRINTED);
});

// Live: docker run -d --name omega-qdrant -p 6333:6333 qdrant/qdrant:v1.15.1
//       OMEGA_TEST_QDRANT_URL=http://127.0.0.1:6333 node scripts/docs/run-snippets.mjs --only integrations/memory/m07/qdrant
test(
  "live: against a real Qdrant server the example prints the lines the page shows",
  { skip: liveSkip("OMEGA_TEST_QDRANT_URL", "docker run -p 6333:6333 qdrant/qdrant:v1.15.1") },
  async (t) => {
    const url = LIVE_URL!.replace(/\/$/, "");
    const names = ["omega_memory_records", "omega_memory_vectors"];
    for (const name of names) {
      const exists = (await http("GET", `${url}/collections/${name}/exists`)).json as { result: { exists: boolean } };
      assert.equal(exists.result.exists, false, `${name} already exists on ${url}; use an empty server`);
    }
    t.after(async () => {
      for (const name of names) await http("DELETE", `${url}/collections/${name}`, undefined, [404]);
    });
    const { lines, result: hits } = await printedBy(t, () => main(url));
    assert.deepEqual(lines, PRINTED);
    const created = ((await http("GET", `${url}/collections`)).json as { result: { collections: { name: string }[] } })
      .result.collections.map((collection) => collection.name);
    for (const name of names) assert.ok(created.includes(name), `${name} was created on the server`);
    assert.equal(hits.length, 1);
  }
);
