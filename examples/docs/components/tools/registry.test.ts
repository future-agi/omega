// A bare ToolRegistry does not validate unless asked; runAgent and createOmega build one that does.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolExecutionContext } from "@omega/core";
import { main } from "./registry.ts";

// execute() needs a context; these calls never touch it.
const context = {} as ToolExecutionContext;

test("without validateInput the body runs on bad input; with it the call fails first", async () => {
  const result = await main(context);
  assert.equal(result.loose.ok, true);
  assert.deepEqual(result.loose.content, { sum: "23" }, "string + number concatenated in the body");
  assert.equal(result.strict.ok, false);
  assert.equal(result.strict.error, "Invalid input for add: input.a must be a number. Fix the arguments and call the tool again.");
  assert.equal(result.missing.ok, false);
  assert.equal(result.missing.error, "Unknown tool: subtract");
  assert.deepEqual(result.offered, ["add"]);
});
