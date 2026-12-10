// Against a server whose collections stay in `LoadStateLoading`, `open` polls every 500 ms and gives
// up once `loadTimeoutMs` has passed, naming the collection.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMilvusStandIn } from "../../milvus-server.ts";
import { withServed } from "../../wire.ts";
import { main } from "./load-timeout.ts";

test("loadTimeoutMs bounds the wait for a collection to load", async () => {
  const milvus = createMilvusStandIn();
  milvus.neverLoads = true;
  const { result } = await withServed("http://127.0.0.1:19530", (m, p, b) => milvus.handle(m, p, b), () =>
    main({ url: "http://127.0.0.1:19530" })
  );
  assert.equal(result.outcome, "milvus collection omega_memory_records did not reach LoadStateLoaded within 1000ms");
  assert.ok(result.waitedMs >= 1_000 && result.waitedMs < 5_000, `waited ${result.waitedMs} ms`);
});
