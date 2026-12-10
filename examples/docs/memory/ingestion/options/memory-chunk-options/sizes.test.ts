import assert from "node:assert/strict";
import { test } from "node:test";
import { chunkMemoryDocument } from "@omega/memory";
import { main } from "./sizes.ts";

const doc = { id: "d", text: "One. Two.", binding: { scope: "global" }, provenance: { sourceUri: "u", channel: "c", actor: "a" } } as const;

test("targetTokens packs paragraphs, overlapTokens repeats the previous tail", async () => {
  assert.deepEqual(await main(), {
    defaults: 1,
    small: [2, 2, 2, 2, 2, 2],
    overlapStart: "Clause 2 sets one payment rule."
  });
});

test("invalid sizes are refused, including a target at or below the default overlap", () => {
  for (const options of [{ targetTokens: 0 }, { maxTokens: 10, targetTokens: 20, overlapTokens: 0 }, { targetTokens: 32 }, { overlapTokens: -1 }]) {
    assert.throws(() => chunkMemoryDocument(doc, options), { code: "MEMING_INVALID_CHUNK_CONFIG" });
  }
});
