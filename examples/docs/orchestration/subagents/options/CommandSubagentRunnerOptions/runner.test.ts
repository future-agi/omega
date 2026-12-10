// defaultTimeoutMs applies when neither the run nor the profile sets a limit, else 120,000 ms;
// previewChars cuts the evidence previews and leaves stdout whole.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./runner.ts";

test("the runner's default limit and preview size", async () => {
  const result = await main();
  assert.equal(result.byRunner, "timed_out after 300 ms");
  assert.equal(result.byProfile, "timed_out after 150 ms");
  assert.equal(result.defaultLimit, 120000);
  assert.equal(result.preview, "xxxxxxxxxxxx...");
  assert.equal(result.taskPreview, "Print forty ...");
  assert.equal(result.fullStdoutBytes, 41);
  assert.equal(result.fullStdoutKept, 40);
});
