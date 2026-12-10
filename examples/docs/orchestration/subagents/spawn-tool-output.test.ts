// The spawn-tool output script prints both tool results and the answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./spawn-tool-output.ts";

test("spawn-tool output lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.equal(log.mock.calls.length, 3);
});
