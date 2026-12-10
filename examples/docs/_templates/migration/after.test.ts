// Template: the migration test runs the "After" code only; before/ is never run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "../../_shared/replay-fetch.ts";
import { main } from "./after.ts";

test("the Omega version does the same task", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay("openai/tool-call", main);
  assert.equal(result.content, "27 + 15 = 42.");
});
