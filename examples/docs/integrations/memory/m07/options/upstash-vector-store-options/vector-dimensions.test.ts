// With an `/info` that reports no dimension, `open` refuses without `vectorDimensions`, and with it
// the store writes rows of that width. When `/info` does report a dimension, the service's value
// wins over the option.
import assert from "node:assert/strict";
import { test } from "node:test";
import { UpstashVectorMemoryStore } from "@omega/memory";
import { createFakeUpstashVectorIndex } from "../../../../../../../packages/memory/src/backends/memory-upstash-vector-fake.ts";
import { withServed } from "../../wire.ts";
import { main } from "./vector-dimensions.ts";

const INDEX_URL = "https://omega-docs-12345-us1-vector.upstash.io";

test("vectorDimensions is the fallback width", async () => {
  const index = createFakeUpstashVectorIndex({ dimension: 4 });
  const noDimension = (method: string, path: string, body: unknown) =>
    path === "/info" ? { result: { vectorCount: 0 } } : index.client.request(method, path, body);
  const { result } = await withServed(INDEX_URL, noDimension, () => main({ url: INDEX_URL, token: "t" }));
  assert.match(result.refused, /\/info reported no dimension and no vectorDimensions fallback was given/);
  const [row] = [...index.namespace("omega_memory_records").values()];
  assert.deepEqual(row!.vector, [1, 0, 0, 0]);
});

test("the dimension /info reports wins over vectorDimensions", async () => {
  const index = createFakeUpstashVectorIndex({ dimension: 4 });
  await withServed(INDEX_URL, (method, path, body) => index.client.request(method, path, body), async () => {
    const store = await UpstashVectorMemoryStore.open({ upstash: { url: INDEX_URL, token: "t" }, vectorDimensions: 8 });
    await store.put({ scope: "global", content: "Four wide, as the index says.", tags: [], importance: 0.5 });
  });
  const [row] = [...index.namespace("omega_memory_records").values()];
  assert.equal(row!.vector.length, 4);
});
