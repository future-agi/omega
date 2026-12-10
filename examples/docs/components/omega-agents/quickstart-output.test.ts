// The output script prints the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./quickstart-output.ts";

test("the output script prints the run's status and tools, then the summary it wrote", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["completed", "file_read, file_write"],
    ["summary.md: Release 2.4 ships Friday; the billing export and the SSO timeout still block it."]
  ]);
});
