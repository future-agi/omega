// A new embedder instance with the same id reuses the shared cache: only the query is embedded.
// Without the shared cache it embeds the query and both candidates again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./vector-cache.ts";

test("a shared vectorCache saves candidate embeds for an embedder with the same id", async () => {
  assert.deepEqual(await main(), { withCache: 1, withoutCache: 3 });
});
