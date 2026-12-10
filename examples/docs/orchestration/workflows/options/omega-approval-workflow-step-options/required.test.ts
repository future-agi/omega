// With required false the run does not wait: no decision reads as approved, and a decision already
// in the run input's metadata is applied as usual.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./required.ts";

test("required false approves by default and still honours a given decision", async () => {
  const { unattended, rejected } = await main();
  assert.equal(unattended.status, "succeeded");
  assert.equal((unattended.output as { approved: boolean }).approved, true);
  assert.equal(rejected.status, "succeeded");
  assert.equal((rejected.output as { approved: boolean }).approved, false);
});
