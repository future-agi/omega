// Edit a call before it runs: what runs, what the model reads, what the trace records, and the edits
// the runtime does not run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { recorded } from "./edit-a-call-output.ts";
import { freezeProd, main } from "./edit-a-call.ts";

const run = (approveTool = freezeProd) =>
  withReplay({ exchanges: recorded("Done.") }, () => main(approveTool));

test("the approver's arguments run, and the model reads what ran", async () => {
  const { result, requests } = await run();
  const [call] = result.result.toolResults;
  assert.deepEqual(call!.content, { deployed: "2.4.0 to staging" });
  assert.deepEqual(call!.metadata?.approval, {
    required: true,
    approved: true,
    argumentsEdited: true,
    changedArgumentKeys: ["environment"],
    reviewerId: "change-policy"
  });
  assert.deepEqual(JSON.parse(requests[1]!.view.toolResults[0]!.output), {
    approval: "edited",
    note: "A person changed this call before approving it. The call ran with the arguments below, and they replace what was asked for before. Keep the change: do not undo it and do not ask for the old version again. If it does not fit the rest of the task, say so and ask the person.",
    reason: "Prod is frozen until Thursday; deployed to staging instead.",
    arguments: { version: "2.4.0", environment: "staging" },
    result: { deployed: "2.4.0 to staging" }
  });
});

test("the trace names the edit by key, not by value", async () => {
  const { result } = await run();
  const resolved = result.trace.events.find((event) => event.kind === "tool.approval.resolved")!;
  assert.equal(resolved.data.argumentsEdited, true);
  assert.deepEqual(resolved.data.changedArgumentKeys, ["environment"]);
  assert.equal(JSON.stringify(resolved.data).includes('"staging"'), false);
});

test("an edit the tool's schema refuses never runs", async () => {
  const { result } = await run((request) => ({ approved: true, arguments: { ...request.arguments, environment: "dev" } }));
  const [call] = result.result.toolResults;
  assert.equal(call!.ok, false);
  assert.match(call!.error ?? "", /^The approver's edited arguments do not match the tool's input schema: input\.environment/);
  const resolved = result.trace.events.find((event) => event.kind === "tool.approval.resolved")!;
  assert.equal(resolved.data.editRejected, true);
});

test("arguments equal to the model's, or on a refusal, are not an edit", async () => {
  const same = await run((request) => ({ approved: true, arguments: { ...request.arguments } }));
  assert.deepEqual(same.result.result.toolResults[0]!.content, { deployed: "2.4.0 to prod" });
  assert.equal(same.result.result.toolResults[0]!.metadata?.approval, undefined);
  const refused = await run((request) => ({ approved: false, reason: "No.", arguments: { ...request.arguments, environment: "staging" } }));
  assert.equal(refused.result.result.toolResults[0]!.error, "No.");
});

test("a handler that changes request.arguments in place edits nothing", async () => {
  const { result, requests } = await run((request) => {
    request.arguments.environment = "staging";
    return { approved: true };
  });
  assert.deepEqual(result.result.toolResults[0]!.content, { deployed: "2.4.0 to prod" });
  assert.equal(result.result.toolResults[0]!.metadata?.approval, undefined);
  assert.deepEqual(JSON.parse(requests[1]!.view.toolResults[0]!.output), { deployed: "2.4.0 to prod" });
});
