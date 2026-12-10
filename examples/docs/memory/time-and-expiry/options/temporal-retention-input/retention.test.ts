import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./retention.ts";

test("only an uncited operational memory idle past the window is an eviction candidate", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), {
    "operational, uncited": "evict-candidate",
    "operational, cited once": "retain",
    "operational, 90-day window": "retain",
    "operational, contested": "retain",
    "operational, superseded": "retain",
    "taught, uncited": "retain"
  });
});
