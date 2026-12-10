// The table on the page: which of the page's failures `isTransientModelError` calls worth another
// attempt. HTTP 4xx other than 429 are not; 429, 5xx, deadlines and lost connections are.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./retried.ts";

test("isTransientModelError on every failure the page shows", async (t) => {
  t.mock.method(console, "log", () => {});
  const rows = await main();
  assert.deepEqual(
    Object.fromEntries(rows.map((row) => [row.name, `${row.status} ${row.transient}`])),
    {
      "invalid-key": "401 false",
      "anthropic-key": "401 false",
      forbidden: "403 false",
      "model-not-found": "404 false",
      "rate-limit": "429 true",
      quota: "429 true",
      "context-length": "400 false",
      "prompt-too-long": "400 false",
      overloaded: "529 true",
      timeout: "TimeoutError true",
      "no-connection": "TypeError true"
    }
  );
});
