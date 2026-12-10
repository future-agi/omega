// start() resolves for every outcome of main: stopped with a value, failed with the error, and
// killed with a value (no error) when main swallows budget_exceeded.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { main } from "./main.ts";

test("the three outcomes of main", async () => {
  const result = await main();
  rmSync(result.root, { recursive: true, force: true });
  assert.deepEqual(result.returned, { status: "stopped", value: "done", error: undefined });
  assert.deepEqual(result.threw, { status: "failed", value: undefined, error: "upstream API returned 503" });
  assert.deepEqual(result.swallowed, { status: "killed", value: "partial", error: undefined });
});
