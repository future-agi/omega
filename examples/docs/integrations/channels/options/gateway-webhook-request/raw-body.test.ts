import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./raw-body.ts";

test("only the raw bytes verify, and the header accessor must ignore case", async () => {
  assert.deepEqual(await main(), { exact: 200, reserialized: 401, caseSensitive: 401 });
});
