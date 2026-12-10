// With the default approval every spawn needs a handler; with approval "never" the profile call runs,
// an unknown profile and a command override fail, and so does the inline command, since profiles are
// given, until allowInlineCommands lists it. previewChars cuts the preview, with your own runner too.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./spawn.ts";

test("profiles, allowInlineCommands, approval, previewChars and runner", async () => {
  const result = await main();
  assert.ok(result.defaultApproval.every((line) => line === "error: Tool approval is required, but no approval handler is configured."));
  assert.deepEqual(result.noApproval, [
    `succeeded: ${"x".repeat(40)}`,
    "error: Unknown subagent profile: linter",
    "error: Subagent profile reviewer does not allow command or args overrides.",
    "error: Subagent inline commands are not allowed by this tool; pass profileId (one of: reviewer)."
  ]);
  assert.equal(result.inlineAllowed[3], "succeeded: inline");
  assert.equal(result.shortPreview[0], "succeeded: xxxxxxxx...");
  assert.equal(result.ownRunner[0], "succeeded: xxxxxxxx...");
});
