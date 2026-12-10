// The skill library: a duplicate key is refused, a new version names its parent, retrieval ranks by
// meaning, and with applyPerfBias a version that failed half its runs ranks below the one that works.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./library.ts";

test("append-only keys, lineage, retrieval and the performance bias", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "same key again: duplicate_key",
    "lineage: parse_csv:v1 -> parse_csv:v2",
    "before outcomes: parse_csv:v1 0.77, parse_csv:v2 0.77",
    "after outcomes: parse_csv:v1 0.77, parse_csv:v2 0.39"
  ]);
});
