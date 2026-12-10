// The Chroma example runs against an in-process stand-in for the Chroma v2 REST endpoints the store
// uses (chroma-server.ts). The store's real fetch client builds every request; `serve` routes the
// default URL, http://127.0.0.1:8000, to the stand-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChromaMemoryStore, InMemoryMemoryStore } from "@omega/memory";
import { createChromaStandIn } from "./chroma-server.ts";
import { main } from "./chroma.ts";
import { main as output } from "./chroma-output.ts";
import { http, liveSkip, printedBy } from "./live-server.ts";
import { withServed } from "./wire.ts";

const URL_DEFAULT = "http://127.0.0.1:8000";
const BASE = "/api/v2/tenants/default_tenant/databases/default_database";
const PRINTED = ["11.90 Invoices above 50,000 USD need a second signature."];
const LIVE_URL = process.env.OMEGA_TEST_CHROMA_URL;

test("the example creates two collections and recalls the invoice rule", async (t) => {
  t.mock.method(console, "log", () => {});
  const chroma = createChromaStandIn();
  const { result: hits, calls } = await withServed(URL_DEFAULT, (m, p, b) => chroma.handle(m, p, b), () => main());
  assert.deepEqual(hits.map((hit) => hit.record.content), ["Invoices above 50,000 USD need a second signature."]);
  const creates = calls.filter((call) => call.path === `${BASE}/collections`).map((call) => call.body);
  assert.deepEqual(creates, [
    { name: "omega_memory_records", get_or_create: true, configuration: { hnsw: { space: "cosine" } } },
    { name: "omega_memory_vectors", get_or_create: true, configuration: { hnsw: { space: "cosine" } } }
  ]);
  const records = chroma.collections.get("default_tenant/default_database/omega_memory_records")!;
  assert.equal(records.rows.size, 2);
  for (const [id, row] of records.rows) {
    assert.equal(JSON.parse(row.document).id, id, "record ids are used as row ids");
    assert.equal(row.document, JSON.stringify(JSON.parse(row.document)), "the record rides as its exact JSON text");
    assert.deepEqual(row.embedding, [0], "record rows carry a constant one-wide embedding");
  }
});

test("scores match the in-process store for the same records and query", async (t) => {
  t.mock.method(console, "log", () => {});
  const chroma = createChromaStandIn();
  const { result: hits } = await withServed(URL_DEFAULT, (m, p, b) => chroma.handle(m, p, b), () => main());
  const local = new InMemoryMemoryStore();
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.9, content: "Invoices above 50,000 USD need a second signature." });
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.4, content: "The espresso machine is descaled every March." });
  const expected = await local.search({ text: "Which invoices need a second signature?", scopes: ["workspace"], workspaceId: "acme" });
  assert.deepEqual(hits.map((hit) => [hit.score.toFixed(2), hit.reason]), expected.map((hit) => [hit.score.toFixed(2), hit.reason]));
});

test("what the store declares", async () => {
  const chroma = createChromaStandIn();
  const { result: described } = await withServed(URL_DEFAULT, (m, p, b) => chroma.handle(m, p, b), async () =>
    (await ChromaMemoryStore.open({ chroma: { url: URL_DEFAULT } })).describe()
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

// Live: docker run -d --name omega-chroma -p 8000:8000 chromadb/chroma:1.0.15
//       OMEGA_TEST_CHROMA_URL=http://127.0.0.1:8000 node scripts/docs/run-snippets.mjs --only integrations/memory/m07/chroma
test(
  "live: against a real Chroma server the example prints the lines the page shows",
  { skip: liveSkip("OMEGA_TEST_CHROMA_URL", "docker run -p 8000:8000 chromadb/chroma:1.0.15") },
  async (t) => {
    const url = LIVE_URL!.replace(/\/$/, "");
    const names = ["omega_memory_records", "omega_memory_vectors"];
    for (const name of names) {
      const { status } = await http("GET", `${url}${BASE}/collections/${name}`, undefined, [404]);
      assert.equal(status, 404, `${name} already exists on ${url}; use an empty server`);
    }
    t.after(async () => {
      for (const name of names) await http("DELETE", `${url}${BASE}/collections/${name}`, undefined, [404]);
    });
    const { lines, result: hits } = await printedBy(t, () => main(url));
    assert.deepEqual(lines, PRINTED);
    for (const name of names) {
      const { status } = await http("GET", `${url}${BASE}/collections/${name}`);
      assert.equal(status, 200, `${name} was created on the server`);
    }
    assert.equal(hits.length, 1);
  }
);
