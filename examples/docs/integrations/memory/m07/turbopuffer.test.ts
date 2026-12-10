// The Turbopuffer example runs against the in-process Turbopuffer emulator kept beside the
// driver (its source, packages/memory/src/backends; tests only, never built into dist or exported). The store's real fetch client builds
// every request; `serve` routes them to the emulator. No request leaves the process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, TurbopufferMemoryStore } from "@omega/memory";
import { createFakeTurbopufferTransport } from "../../../../../packages/memory/src/backends/memory-turbopuffer-fake.ts";
import { main } from "./turbopuffer.ts";
import { withEnv, withServed } from "./wire.ts";
import { pageOutputAfter } from "../live-output.ts";

const BASE = "https://gcp-us-central1.turbopuffer.com";
const ENV = { TURBOPUFFER_BASE_URL: BASE, TURBOPUFFER_API_KEY: "docs-example-key" };

test("the example recalls the invoice rule", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const fake = createFakeTurbopufferTransport();
  const { result: hits, calls } = await withEnv(ENV, () =>
    withServed(BASE, (method, path, body) => fake.request(method, path, body), () => main())
  );
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), pageOutputAfter("docs/public-docs/integrations/memory/turbopuffer.md", "examples/docs/integrations/memory/m07/turbopuffer.ts"), "prints what the page shows");
  assert.deepEqual(hits.map((hit) => hit.record.content), ["Invoices above 50,000 USD need a second signature."]);

  assert.equal(`${calls[0]!.method} ${calls[0]!.path}`, "GET /v1/namespaces");
  for (const call of calls) assert.equal(call.headers.authorization, "Bearer docs-example-key");
  const writes = calls.filter((call) => call.path === "/v2/namespaces/omega_memory_records");
  assert.equal(writes.length, 2);
  for (const call of writes) {
    const body = call.body as { distance_metric: string; schema: unknown; upsert_rows: Record<string, unknown>[] };
    assert.equal(body.distance_metric, "cosine_distance", "sent on every write, even a vectorless one");
    assert.deepEqual(body.schema, { record: { type: "string", filterable: false } });
    const [row] = body.upsert_rows;
    assert.equal("vector" in row!, false, "record rows carry no vector");
    assert.equal(String(row!.record), JSON.stringify(JSON.parse(String(row!.record))), "the record rides as its exact JSON text");
  }
});

test("missing variables stop the example before any request", async () => {
  await assert.rejects(
    withEnv({ TURBOPUFFER_BASE_URL: "", TURBOPUFFER_API_KEY: "" }, () => main()),
    /Set TURBOPUFFER_BASE_URL and TURBOPUFFER_API_KEY/
  );
});

test("scores match the in-process store for the same records and query", async (t) => {
  t.mock.method(console, "log", () => {});
  const fake = createFakeTurbopufferTransport();
  const { result: hits } = await withEnv(ENV, () =>
    withServed(BASE, (method, path, body) => fake.request(method, path, body), () => main())
  );
  const local = new InMemoryMemoryStore();
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.9, content: "Invoices above 50,000 USD need a second signature." });
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.4, content: "The espresso machine is descaled every March." });
  const expected = await local.search({ text: "Which invoices need a second signature?", scopes: ["workspace"], workspaceId: "acme" });
  assert.deepEqual(hits.map((hit) => [hit.score.toFixed(2), hit.reason]), expected.map((hit) => [hit.score.toFixed(2), hit.reason]));
});

test("what the store declares, and the 64-byte id cap", async () => {
  const store = await TurbopufferMemoryStore.open({ client: createFakeTurbopufferTransport() });
  const described = store.describe();
  assert.equal(described.retrievalMode, "exact");
  assert.equal(described.capabilities.vectorSearch, true);
  assert.equal(described.capabilities.operationLog, false);
  assert.equal(described.capabilities.sharedBlocks, false);
  assert.equal(described.capabilities.versionedSnapshots, false);
  await assert.rejects(
    store.putExact({ id: "x".repeat(65), scope: "global", content: "too long an id", tags: [], importance: 0.5, createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z" }),
    /record id is 65 bytes, which exceeds the documented 64-byte id limit/
  );
});
