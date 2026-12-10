// goalStack's effect on the requests: an extra tool, and a [GOAL STACK] block while a subgoal is open.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./goal-stack.ts";
import { answer, readCall, toolCall } from "./replies.ts";

test("the model pushes and pops a subgoal; the block shows only while it is open", async () => {
  const exchanges = [
    toolCall("01", "omega_subgoal", { action: "push", goal: "Read page 1" }),
    readCall("02", 1),
    toolCall("03", "omega_subgoal", { action: "pop" }),
    answer("04", "Page 1 lists revenue, costs and notes.")
  ];
  const { result, requests } = await withReplay({ exchanges }, main);
  const anchor = "Read the report page by page, then summarise it.\n\n[ANCHOR:GOAL] Read page 1, then summarise it.";

  assert.ok(requests.every((r) => r.view.tools.join() === "read_page,omega_subgoal"));
  assert.equal(requests[0]!.view.system, anchor);
  const block = "[GOAL STACK — 1 open]\n1. (g1, opened t0, last progress t0) Read page 1   <- current";
  assert.equal(requests[1]!.view.system, `${anchor}\n\n${block}`);
  assert.equal(requests[2]!.view.system, `${anchor}\n\n${block}`);
  assert.equal(requests[3]!.view.system, anchor, "popped: no block");
  assert.equal(result.openAfterRun, 0);
  assert.equal(result.result.content, "Page 1 lists revenue, costs and notes.");
});

test("a subgoal left open by one run is still open in the next run of the app", async () => {
  const { GoalStack, RuntimeContextManager } = await import("@omega/core");
  const { readerApp } = await import("./reader.ts");
  const goalStack = new GoalStack();
  const contextManager = new RuntimeContextManager({
    windowMax: 10_000,
    thresholds: {
      compactAtTokenFraction: 0.7,
      stuckRepeatCount: 3,
      stallTurns: 6,
      maxFreshStarts: 2,
      consolidateAtEpisodicPressure: 1_000_000
    },
    goalStack
  });
  const exchanges = [
    toolCall("01", "omega_subgoal", { action: "push", goal: "Read page 1" }),
    answer("02", "Started."),
    answer("03", "Hello.")
  ];
  const { requests } = await withReplay({ exchanges }, async () => {
    const { app } = readerApp(contextManager);
    await app.run("Read page 1.");
    return app.run("Say hello.");
  });
  assert.equal(goalStack.depth(), 1);
  assert.ok(requests[2]!.view.system.includes("[GOAL STACK — 1 open]"), requests[2]!.view.system);
});
