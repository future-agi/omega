// `pinecone` builds the fetch client: every request goes to `host` with the key and the pinned API
// version, through `fetch` when one is given. `client` replaces the fetch client entirely, and a
// store with neither refuses to open.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePineconeTransport } from "../../../../../../../packages/memory/src/backends/memory-pinecone-fake.ts";
import { withServed } from "../../wire.ts";
import { main } from "./transport.ts";

const HOST = "https://omega-docs-abc123.svc.aped-4627-b74a.pinecone.io";

test("pinecone options, a custom fetch, and a custom client", async () => {
  const fake = createFakePineconeTransport({ dimension: 4 });
  const { result, calls } = await withServed(HOST, (method, path, body) => fake.request(method, path, body), () =>
    main(HOST, "docs-example-key")
  );
  const direct = calls.slice(0, result.fetched);
  assert.ok(result.fetched >= 2, "open() asks describe_index_stats, then lists the records namespace");
  for (const call of direct) {
    assert.ok(call.url.startsWith(`${HOST}/`));
    assert.equal(call.headers["api-key"], "docs-example-key");
    assert.equal(call.headers["x-pinecone-api-version"], "2025-01");
  }
  assert.deepEqual(result.seen.slice(0, 2), [
    "POST /describe_index_stats",
    "GET /vectors/list?namespace=omega_memory_records&limit=100"
  ]);
  assert.equal(calls.length, result.fetched + result.seen.length, "the ignored host was never contacted");
  assert.match(result.refused, /supply either `client` \(a transport\) or `pinecone`/);
});

test("apiVersion defaults to 2025-01", async () => {
  const fake = createFakePineconeTransport({ dimension: 4 });
  const { calls } = await withServed(HOST, (method, path, body) => fake.request(method, path, body), async () => {
    const { PineconeMemoryStore } = await import("@omega/memory");
    await PineconeMemoryStore.open({ pinecone: { host: HOST, apiKey: "k" } });
  });
  assert.ok(calls.every((call) => call.headers["x-pinecone-api-version"] === "2025-01"));
});

test("apiVersion is the X-Pinecone-API-Version header on every request", async () => {
  const fake = createFakePineconeTransport({ dimension: 4 });
  const { calls } = await withServed(HOST, (method, path, body) => fake.request(method, path, body), async () => {
    const { PineconeMemoryStore } = await import("@omega/memory");
    await PineconeMemoryStore.open({ pinecone: { host: HOST, apiKey: "k", apiVersion: "2025-04" } });
  });
  assert.ok(calls.length >= 2);
  assert.ok(calls.every((call) => call.headers["x-pinecone-api-version"] === "2025-04"));
});
