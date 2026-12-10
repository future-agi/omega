// The upgrade pair for the change to forge_tool and compose_tool under fullAccess: false: every call
// now goes to the approval handler, and with no handler it is refused. before.ts has no handler;
// after.ts passes approveTool, and the tool is added to toolkit.registry only when the review
// approves it. The last test pins the known issue "Tools forged by the toolkit are not callable in
// the app that forged them": when it is fixed, its final assertions fail and the page must change.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolApprovalRequest, ToolExecutionContext } from "@omega/core";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";
import { builderModel, SLUGIFY_CODE } from "./builder-model.ts";

test("before.ts: with no approveTool the forge_tool call is refused and nothing is added", async () => {
  const { answer, calls, slugify } = await before(builderModel());
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.name, "forge_tool");
  assert.equal(calls[0]!.ok, false);
  assert.equal(calls[0]!.error, "Tool approval is required, but no approval handler is configured.");
  assert.equal(slugify, undefined, "the forged tool was never added");
  assert.equal(answer, "I could not add the tool.");
});

test("after.ts: the handler receives the forge_tool call with its code; approved, the tool is added to toolkit.registry", async () => {
  const seen: ToolApprovalRequest[] = [];
  const model = builderModel();
  const { answer, calls, slugify } = await after(model, async (request) => {
    seen.push(request);
    return true;
  });
  assert.ok(model.offered[0]!.includes("forge_tool"), "the model is offered the toolkit's forge_tool");
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.toolName, "forge_tool");
  assert.equal(seen[0]!.arguments.code, SLUGIFY_CODE, "the reviewer sees the code before it runs");
  assert.equal(seen[0]!.annotations?.approval?.mode, "always");
  assert.equal(calls[0]!.ok, true);
  assert.equal((calls[0]!.content as { attached: boolean }).attached, true);
  assert.ok(slugify !== undefined, "slugify is in the toolkit's registry");
  assert.equal(await slugify.execute({ text: "Release Notes 2026" }, {} as ToolExecutionContext), "release-notes-2026");
  assert.equal(answer, "slugify was added to the toolkit.");
});

test("after.ts: declined, the call is refused with the handler's reviewer and nothing is added", async () => {
  const { answer, calls, slugify } = await after(builderModel(), async () => false);
  assert.equal(calls[0]!.ok, false);
  assert.equal(calls[0]!.error, "Tool approval was rejected.");
  assert.deepEqual(calls[0]!.metadata?.approval, {
    required: true,
    approved: false,
    reviewerId: "tools-review"
  });
  assert.equal(slugify, undefined);
  assert.equal(answer, "I could not add the tool.");
});

test("known issue: the app that forged slugify never offers it, and a call to it is an unknown tool", async () => {
  const model = builderModel();
  const { app, slugify } = await after(model, async () => true);
  assert.ok(slugify !== undefined, "the approved tool is in toolkit.registry");

  const firstRequestOfRun2 = model.offered.length;
  const second = await app.run("builder", "Slugify Release Notes 2026");
  const offeredInRun2 = model.offered.slice(firstRequestOfRun2);
  assert.ok(offeredInRun2.length > 0);
  for (const names of offeredInRun2) {
    assert.ok(names.includes("forge_tool"));
    assert.ok(!names.includes("slugify"), "createOmega copied toolkit.tools before slugify existed");
  }
  assert.equal(second.toolResults.length, 1);
  assert.equal(second.toolResults[0]!.name, "slugify");
  assert.equal(second.toolResults[0]!.ok, false);
  assert.equal(second.toolResults[0]!.error, "Unknown tool: slugify");
});
