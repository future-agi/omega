// The Milvus example runs against an in-process stand-in for the Milvus RESTful v2 calls the store
// makes (milvus-server.ts). The store's real fetch client builds every request; `serve` routes the
// default URL, http://127.0.0.1:19530, to the stand-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, MilvusMemoryStore } from "@omega/memory";
import { createMilvusStandIn } from "./milvus-server.ts";
import { main } from "./milvus.ts";
import { main as output } from "./milvus-output.ts";
import { http, liveSkip, printedBy } from "./live-server.ts";
import { withServed } from "./wire.ts";

const URL_DEFAULT = "http://127.0.0.1:19530";
const PRINTED = ["11.90 Invoices above 50,000 USD need a second signature."];
const LIVE_URL = process.env.OMEGA_TEST_MILVUS_URL;

test("the example creates, indexes and loads two collections, then recalls the invoice rule", async (t) => {
  t.mock.method(console, "log", () => {});
  const milvus = createMilvusStandIn();
  const { result: hits, calls } = await withServed(URL_DEFAULT, (m, p, b) => milvus.handle(m, p, b), () => main());
  assert.deepEqual(hits.map((hit) => hit.record.content), ["Invoices above 50,000 USD need a second signature."]);
  const setup = calls
    .filter((call) => /collections\/(create|load)|indexes\/create/.test(call.path))
    .map((call) => `${call.path.replace("/v2/vectordb", "")} ${(call.body as { collectionName: string }).collectionName}`);
  assert.deepEqual(setup, [
    "/collections/create omega_memory_records",
    "/indexes/create omega_memory_records",
    "/collections/load omega_memory_records",
    "/collections/create omega_memory_vectors",
    "/indexes/create omega_memory_vectors",
    "/collections/load omega_memory_vectors"
  ]);
  const created = calls.find((call) => call.path.endsWith("/collections/create"))!.body as { schema: { fields: { fieldName: string; dataType: string }[] } };
  assert.deepEqual(created.schema.fields.map((field) => `${field.fieldName}:${field.dataType}`), [
    "id:VarChar",
    "scope:VarChar",
    "seq:Int64",
    "record:VarChar",
    "vector:FloatVector"
  ]);
  const queries = calls.filter((call) => call.path.endsWith("/entities/query"));
  assert.ok(queries.every((call) => (call.body as { consistencyLevel: string }).consistencyLevel === "Strong"));
  const rows = [...milvus.collections.get("omega_memory_records")!.rows.values()];
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.deepEqual(row.vector, [1, 0], "record rows carry a constant two-wide placeholder");
    assert.equal(String(row.record), JSON.stringify(JSON.parse(String(row.record))), "the record rides as its exact JSON text");
  }
});

test("scores match the in-process store for the same records and query", async (t) => {
  t.mock.method(console, "log", () => {});
  const milvus = createMilvusStandIn();
  const { result: hits } = await withServed(URL_DEFAULT, (m, p, b) => milvus.handle(m, p, b), () => main());
  const local = new InMemoryMemoryStore();
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.9, content: "Invoices above 50,000 USD need a second signature." });
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.4, content: "The espresso machine is descaled every March." });
  const expected = await local.search({ text: "Which invoices need a second signature?", scopes: ["workspace"], workspaceId: "acme" });
  assert.deepEqual(hits.map((hit) => [hit.score.toFixed(2), hit.reason]), expected.map((hit) => [hit.score.toFixed(2), hit.reason]));
});

test("what the store declares: no ANN mode", async () => {
  const milvus = createMilvusStandIn();
  const { result: described } = await withServed(URL_DEFAULT, (m, p, b) => milvus.handle(m, p, b), async () =>
    (await MilvusMemoryStore.open({ milvus: { url: URL_DEFAULT } })).describe()
  );
  assert.equal("retrievalMode" in described, false);
  assert.equal(described.capabilities.vectorSearch, true);
  assert.equal(described.capabilities.operationLog, false);
  assert.equal(described.capabilities.sharedBlocks, false);
  assert.equal(described.capabilities.versionedSnapshots, false);
});

test("a record over the VarChar limit is refused before it is sent", async () => {
  const milvus = createMilvusStandIn();
  const { result } = await withServed(URL_DEFAULT, (m, p, b) => milvus.handle(m, p, b), async () => {
    const store = await MilvusMemoryStore.open({ milvus: { url: URL_DEFAULT } });
    return store.put({ scope: "global", content: "x".repeat(70_000), tags: [], importance: 0.5 }).then(() => "stored", (error: Error) => error.message);
  });
  assert.match(result, /serialises to \d+ chars, over the VarChar ceiling 65535/);
});

test("the output script prints the ranked hit", async (t) => {
  const { lines } = await printedBy(t, () => output());
  assert.deepEqual(lines, PRINTED);
});

// Live: start milvusdb/milvus:v2.5.14 standalone as the Milvus page shows, then
//       OMEGA_TEST_MILVUS_URL=http://127.0.0.1:19530 node scripts/docs/run-snippets.mjs --only integrations/memory/m07/milvus
test(
  "live: against a real Milvus server the example prints the lines the page shows",
  { skip: liveSkip("OMEGA_TEST_MILVUS_URL", "milvusdb/milvus:v2.5.14 standalone on port 19530") },
  async (t) => {
    const url = LIVE_URL!.replace(/\/$/, "");
    const names = ["omega_memory_records", "omega_memory_vectors"];
    const has = async (collectionName: string) =>
      ((await http("POST", `${url}/v2/vectordb/collections/has`, { collectionName })).json as { data: { has: boolean } }).data.has;
    for (const name of names) assert.equal(await has(name), false, `${name} already exists on ${url}; use an empty server`);
    t.after(async () => {
      for (const name of names) await http("POST", `${url}/v2/vectordb/collections/drop`, { collectionName: name });
    });
    const { lines, result: hits } = await printedBy(t, () => main(url));
    assert.deepEqual(lines, PRINTED);
    for (const name of names) assert.equal(await has(name), true, `${name} was created on the server`);
    assert.equal(hits.length, 1);
  }
);
