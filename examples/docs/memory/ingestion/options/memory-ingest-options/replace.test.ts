import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./replace.ts";

test("re-ingest replaces by default; skipReplace keeps the old generation", async () => {
  assert.deepEqual(await main(), {
    replaced: ["Support answers within four hours."],
    accumulated: ["Support answers within four hours.", "Support answers within two hours."]
  });
});
