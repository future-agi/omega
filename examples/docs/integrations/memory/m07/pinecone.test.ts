// The Pinecone example runs against the in-process Pinecone emulator kept beside the driver
// (its source, packages/memory/src/backends; tests only, never built into dist or exported). The store's real fetch client builds every
// request; `serve` routes them to the emulator. No request leaves the process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, PineconeMemoryStore } from "@omega/memory";
import { createFakePineconeTransport } from "../../../../../packages/memory/src/backends/memory-pinecone-fake.ts";
import { main } from "./pinecone.ts";
import { withEnv, withServed } from "./wire.ts";
import { pageOutputAfter } from "../live-output.ts";

const HOST = "https://omega-docs-abc123.svc.aped-4627-b74a.pinecone.io";
const ENV = { PINECONE_INDEX_HOST: HOST, PINECONE_API_KEY: "docs-example-key" };

test("the example recalls the invoice rule from the index", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const fake = createFakePineconeTransport({ dimension: 4 });
  const { result: hits, calls } = await withEnv(ENV, () =>
    withServed(HOST, (method, path, body) => fake.request(method, path, body), () => main())
  );
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), pageOutputAfter("docs/public-docs/integrations/memory/pinecone.md", "examples/docs/integrations/memory/m07/pinecone.ts"), "prints what the page shows");
  assert.deepEqual(
    hits.map((hit) => hit.record.content),
    ["Invoices above 50,000 USD need a second signature."]
  );

  assert.equal(`${calls[0]!.method} ${calls[0]!.path}`, "POST /describe_index_stats");
  for (const call of calls) {
    assert.equal(call.headers["api-key"], "docs-example-key");
    assert.equal(call.headers["x-pinecone-api-version"], "2025-01");
  }
  const upserts = calls.filter((call) => call.path === "/vectors/upsert");
  assert.equal(upserts.length, 2);
  for (const call of upserts) {
    const body = call.body as { namespace: string; vectors: { values: number[]; metadata: Record<string, unknown> }[] };
    assert.equal(body.namespace, "omega_memory_records");
    const [vector] = body.vectors;
    assert.deepEqual(vector!.values, [1, 0, 0, 0], "a record row carries a constant placeholder vector");
    const record = JSON.parse(String(vector!.metadata.record)) as { content: string };
    assert.equal(String(vector!.metadata.record), JSON.stringify(record), "the record rides as its exact JSON text");
  }
});

test("missing variables stop the example before any request", async () => {
  const empty = { PINECONE_INDEX_HOST: "", PINECONE_API_KEY: "" };
  await assert.rejects(withEnv(empty, () => main()), /Set PINECONE_INDEX_HOST and PINECONE_API_KEY/);
});

test("scores match the in-process store for the same records and query", async (t) => {
  t.mock.method(console, "log", () => {});
  const fake = createFakePineconeTransport({ dimension: 4 });
  const { result: hits } = await withEnv(ENV, () =>
    withServed(HOST, (method, path, body) => fake.request(method, path, body), () => main())
  );
  const local = new InMemoryMemoryStore();
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.9, content: "Invoices above 50,000 USD need a second signature." });
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.4, content: "The espresso machine is descaled every March." });
  const expected = await local.search({ text: "Which invoices need a second signature?", scopes: ["workspace"], workspaceId: "acme" });
  assert.deepEqual(
    hits.map((hit) => [hit.score.toFixed(2), hit.reason]),
    expected.map((hit) => [hit.score.toFixed(2), hit.reason])
  );
});

test("what the store declares: exact mode, records and vectors, no operation log", async () => {
  const store = await PineconeMemoryStore.open({ client: createFakePineconeTransport({ dimension: 4 }) });
  const described = store.describe();
  assert.equal(described.retrievalMode, "exact");
  assert.equal(described.capabilities.vectorSearch, true);
  assert.equal(described.capabilities.keywordSearch, true);
  assert.equal(described.capabilities.operationLog, false);
  assert.equal(described.capabilities.sharedBlocks, false);
  assert.equal(described.capabilities.versionedSnapshots, false);
  assert.equal(described.capabilities.transactions, false);
  const withGraph = await PineconeMemoryStore.open({ client: createFakePineconeTransport({ dimension: 4 }), graph: true });
  assert.equal(withGraph.describe().capabilities.relationGraph, true);
});
