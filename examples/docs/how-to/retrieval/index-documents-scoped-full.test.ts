// No key and no network: a fixed two-axis embedder stands in for an embedding model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./index-documents-scoped-full.js";

const embedder = { dimensions: 2, embedBatch: async (texts: readonly string[]) => texts.map((text) => [text.length, 1]) };

test("a streamed run adds both sources, and a scoped_full rerun replaces only the faq page's old hash", async () => {
  const { first, second } = await main(embedder);
  assert.deepEqual(first, { numAdded: 2, numUpdated: 0, numSkipped: 0, numDeleted: 0 });
  assert.deepEqual(second, { numAdded: 1, numUpdated: 0, numSkipped: 0, numDeleted: 1 });
});
