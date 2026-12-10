import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryIngestError, pdfConnector } from "@omega/memory";
import { main } from "./limits.ts";

test("each lowered budget refuses the document; a raised one is clamped and changes nothing", async () => {
  assert.deepEqual(await main(), {
    defaults: "2 page(s)",
    maxSourceBytes: "PDF source is 1303 bytes, above the 1000-byte parser limit",
    maxDecompressedBytes: "PDF object 4 exceeds the bounded decompression budget (50 bytes)",
    maxExtractedChars: "PDF decoded text work exceeds the 40-character document budget",
    aboveTheCeiling: "2 page(s)"
  });
});

test("the refusals carry MEMING_UNREADABLE_SOURCE", () => {
  const bytes = new Uint8Array(1_001).fill(32);
  assert.throws(
    () => pdfConnector({ maxSourceBytes: 1_000 }).parse({ uri: "file:///x.pdf", bytes }),
    (error) => error instanceof MemoryIngestError && error.code === "MEMING_UNREADABLE_SOURCE"
  );
});
