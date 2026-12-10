import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, ingestMemoryDocument } from "@omega/memory";
import { main } from "./chunking.ts";

test("chunking changes how many records one document becomes; re-ingest replaces them", async () => {
  assert.deepEqual(await main(), { whole: 1, split: 6, stored: 6 });
});

test("an invalid chunking option is refused before anything is written", async () => {
  const store = new InMemoryMemoryStore();
  const doc = {
    id: "d",
    text: "One paragraph.",
    binding: { scope: "org", orgId: "acme" },
    provenance: { sourceUri: "u", channel: "c", actor: "a" }
  } as const;
  await assert.rejects(ingestMemoryDocument(doc, { store, chunking: { targetTokens: 10 } }), {
    code: "MEMING_INVALID_CHUNK_CONFIG"
  });
  assert.equal((await store.list()).length, 0);
});
