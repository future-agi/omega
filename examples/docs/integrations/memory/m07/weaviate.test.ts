// The Weaviate example runs against an in-process stand-in for the Weaviate endpoints the store uses
// (weaviate-server.ts). The store's real fetch client builds every request; `serve` routes the
// default URL, http://127.0.0.1:8080, to the stand-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, WeaviateMemoryStore, weaviateObjectId } from "@omega/memory";
import { main } from "./weaviate.ts";
import { main as output } from "./weaviate-output.ts";
import { http, liveSkip, printedBy } from "./live-server.ts";
import { createWeaviateStandIn } from "./weaviate-server.ts";
import { withServed } from "./wire.ts";

const URL_DEFAULT = "http://127.0.0.1:8080";
const PRINTED = ["11.90 Invoices above 50,000 USD need a second signature."];
const LIVE_URL = process.env.OMEGA_TEST_WEAVIATE_URL;

test("the example creates two classes and recalls the invoice rule", async (t) => {
  t.mock.method(console, "log", () => {});
  const weaviate = createWeaviateStandIn();
  const { result: hits, calls } = await withServed(URL_DEFAULT, (m, p, b) => weaviate.handle(m, p, b), () => main());
  assert.deepEqual(hits.map((hit) => hit.record.content), ["Invoices above 50,000 USD need a second signature."]);
  const creates = calls.filter((call) => call.method === "POST" && call.path === "/v1/schema").map((call) => call.body as { class: string; vectorizer: string });
  assert.deepEqual(creates.map((body) => [body.class, body.vectorizer]), [
    ["OmegaMemoryRecords", "none"],
    ["OmegaMemoryVectors", "none"]
  ]);
  const objects = [...weaviate.classes.get("OmegaMemoryRecords")!.values()];
  assert.equal(objects.length, 2);
  for (const object of objects) {
    assert.equal(object.id, weaviateObjectId(String(object.properties.recordId)), "the object id is the record id folded into a UUID");
    const text = String(object.properties.document);
    assert.equal(text, JSON.stringify(JSON.parse(text)), "the record rides as its exact JSON text");
  }
});

test("scores match the in-process store for the same records and query", async (t) => {
  t.mock.method(console, "log", () => {});
  const weaviate = createWeaviateStandIn();
  const { result: hits } = await withServed(URL_DEFAULT, (m, p, b) => weaviate.handle(m, p, b), () => main());
  const local = new InMemoryMemoryStore();
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.9, content: "Invoices above 50,000 USD need a second signature." });
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.4, content: "The espresso machine is descaled every March." });
  const expected = await local.search({ text: "Which invoices need a second signature?", scopes: ["workspace"], workspaceId: "acme" });
  assert.deepEqual(hits.map((hit) => [hit.score.toFixed(2), hit.reason]), expected.map((hit) => [hit.score.toFixed(2), hit.reason]));
});

test("what the store declares", async () => {
  const weaviate = createWeaviateStandIn();
  const { result: described } = await withServed(URL_DEFAULT, (m, p, b) => weaviate.handle(m, p, b), async () =>
    (await WeaviateMemoryStore.open({ weaviate: { url: URL_DEFAULT } })).describe()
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

// Live: start semitechnologies/weaviate:1.27.1 as the Weaviate page shows, then
//       OMEGA_TEST_WEAVIATE_URL=http://127.0.0.1:8080 node scripts/docs/run-snippets.mjs --only integrations/memory/m07/weaviate
test(
  "live: against a real Weaviate server the example prints the lines the page shows",
  { skip: liveSkip("OMEGA_TEST_WEAVIATE_URL", "semitechnologies/weaviate:1.27.1 on port 8080") },
  async (t) => {
    const url = LIVE_URL!.replace(/\/$/, "");
    const classes = ["OmegaMemoryRecords", "OmegaMemoryVectors"];
    for (const name of classes) {
      const { status } = await http("GET", `${url}/v1/schema/${name}`, undefined, [404]);
      assert.equal(status, 404, `${name} already exists on ${url}; use an empty server`);
    }
    t.after(async () => {
      for (const name of classes) await http("DELETE", `${url}/v1/schema/${name}`, undefined, [400, 404]);
    });
    const { lines, result: hits } = await printedBy(t, () => main(url));
    assert.deepEqual(lines, PRINTED);
    for (const name of classes) {
      const { status } = await http("GET", `${url}/v1/schema/${name}`);
      assert.equal(status, 200, `${name} was created on the server`);
    }
    assert.equal(hits.length, 1);
  }
);
