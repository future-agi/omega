// The router tries type, then each fallback in order. A typed failure moves on and is recorded in
// failures; when every strategy fails, run rejects with SwarmRouterError all_failed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega, createSwarmRouter, SwarmRouterError } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { main } from "./fallback.ts";

test("the fallback order", async () => {
  assert.deepEqual(await main(), {
    strategy: "sequential",
    output: "Echo: Echo: Summarize Q3.",
    failures: ["group-chat: GroupChatAllBidsFailedError", "hierarchical: HierarchicalSwarmError INVALID_PLAN"],
    allFailed: "all_failed: Every swarm router strategy failed: group-chat. Inspect error.failures for each strategy's error (error.cause is the last one), fix it, then retry."
  });
});

test("all_failed preserves the workflow_failed error and its failed steps", async () => {
  const model = functionModel({ respond: () => new Error("Reviewer is down.") });
  const app = createOmega({
    agents: [agent({ id: "reviewer", name: "Reviewer", instructions: "Review.", model: model.id })],
    providers: [model]
  });
  const router = createSwarmRouter({ app, type: "sequential", agents: ["reviewer"] });
  await assert.rejects(router.run("Review the plan."), (error: unknown) => {
    assert.ok(error instanceof SwarmRouterError);
    assert.equal(error.code, "all_failed");
    assert.equal(error.message, "Every swarm router strategy failed: sequential. Inspect error.failures for each strategy's error (error.cause is the last one), fix it, then retry.");
    assert.equal(error.result, undefined);
    assert.equal(error.failures.length, 1);
    assert.equal(error.failures[0]?.strategy, "sequential");
    const workflow = error.failures[0]?.error;
    assert.equal(error.cause, workflow);
    assert.ok(workflow instanceof SwarmRouterError);
    assert.equal(workflow.code, "workflow_failed");
    assert.equal(workflow.message, "The workflow strategy run failed. Inspect error.result.steps for the failed step.");
    assert.deepEqual(workflow.failures, []);
    assert.equal(Object.hasOwn(workflow, "cause"), false);
    assert.equal(workflow.result?.status, "failed");
    assert.ok(workflow.result?.steps.some((step) => step.status === "failed"));
    return true;
  });
});
