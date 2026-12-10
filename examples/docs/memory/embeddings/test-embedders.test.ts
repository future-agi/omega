// The forge embedder ranks by character codes: it returns the hiking record even for "zzzz". The
// token-hash embedder is lexical: it finds a record only through shared words.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./test-embedders.ts";

test("the deterministic embedders run the leg without knowing meaning", async () => {
  const hiking = "Alice goes hiking in the Alps every summer.";
  assert.deepEqual(await main(), {
    "forge / outdoor activities": hiking,
    "forge / zzzz": hiking,
    "forge / summer hiking": hiking,
    "token-hash / outdoor activities": "(nothing)",
    "token-hash / zzzz": "(nothing)",
    "token-hash / summer hiking": hiking
  });
});
