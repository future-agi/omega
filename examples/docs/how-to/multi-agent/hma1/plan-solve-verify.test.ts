// "Plan, solve and verify": the team runs one agent per superstep, each agent sees only the previous
// answer and only its own tools, the verifier recomputes the total itself, a rejected quote still
// ends `succeeded` (so the caller gates on the verdict), and the team graph carries its agents' tools
// (a JSON copy of it does not, and fails at the solver).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmega, createProviderFromModel, defineTeam } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { checkQuote, main as team, planner, priceOrder, solver, verifier } from "./plan-solve-verify.ts";
import { CORRECT, main as check, PLAN, QUESTION, WRONG } from "./plan-solve-verify-check.ts";

test("step 1: the verifier's tool recomputes the total from the catalog", async () => {
  const lines = [{ item: "widget" as const, quantity: 1 }, { item: "gadget" as const, quantity: 2 }];
  const context = {} as Parameters<typeof checkQuote.execute>[1];
  assert.deepEqual(await priceOrder.execute({ lines, taxPercent: 8 }, context), { totalUsd: 64.8 });
  assert.deepEqual(await checkQuote.execute({ lines, taxPercent: 8, claimedUsd: 60 }, context), {
    ok: false,
    expectedUsd: 64.8,
    claimedUsd: 60
  });
});

test("steps 2 and 3: one agent per superstep, each shown only the previous answer and its own tools", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: CORRECT }, () => team(QUESTION));
  const { run, accepted } = result;
  assert.equal(accepted, true);
  assert.deepEqual(run.steps.map((step) => [step.nodeId, step.superstep]), [
    ["input", 0], ["agent_1_planner", 1], ["agent_2_solver", 2], ["agent_3_verifier", 3], ["final", 4]
  ]);
  assert.deepEqual(requests.map((request) => request.view.tools), [[], ["price_order"], ["price_order"], ["check_quote"], ["check_quote"]]);
  const users = (n: number) => requests[n]!.view.messages.filter((m) => m.role === "user").map((m) => m.text);
  assert.deepEqual(users(1), [PLAN], "the solver's only input is the plan");
  for (const n of [1, 2, 3, 4]) {
    assert.ok(!requests[n]!.view.messages.some((m) => m.text.includes(QUESTION)), `request ${n + 1} never shows the question`);
  }
  assert.deepEqual([planner, solver, verifier].map((a) => a.spec.id), ["planner", "solver", "verifier"]);
});

test("step 4: a rejected quote still ends `succeeded`, so the caller reads the verdict", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: WRONG }, () => team(QUESTION));
  assert.equal(result.run.status, "succeeded");
  assert.equal(result.run.output, "REJECTED: claimed $60.00, expected $64.80.");
  assert.equal(result.accepted, false);
  const verifierStep = result.run.steps.find((step) => step.nodeId === "agent_3_verifier")!;
  const toolResults = (verifierStep.output as { toolResults: { name: string; content: unknown }[] }).toolResults;
  assert.deepEqual(toolResults.map((r) => [r.name, r.content]), [["check_quote", { ok: false, expectedUsd: 64.8, claimedUsd: 60 }]]);
});

test("the team carries its agents' tools, so an app without the agents runs it; a JSON copy of the graph does not", async () => {
  const graph = defineTeam({ name: "Purchasing team", agents: [planner, solver, verifier], handoff: "previous" });
  const bare = () => createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const { result: run } = await withReplay({ exchanges: CORRECT }, () => bare().runWorkflow(graph, QUESTION));
  assert.equal(run.status, "succeeded");
  assert.match(String(run.output), /^VERIFIED/);

  const copy = JSON.parse(JSON.stringify(graph)) as typeof graph;
  const { result: copied, requests } = await withReplay({ exchanges: CORRECT.slice(0, 1) }, () => bare().runWorkflow(copy, QUESTION));
  assert.equal(requests.length, 1, "only the planner's call");
  assert.equal(copied.status, "failed");
  assert.deepEqual(copied.output, { error: "Agent contract blocked:\n$.tools[0]: No tool is registered for 'price_order'." });
});

test("check that it works: the page's output", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "a correct quote",
    "status: succeeded",
    "verdict: VERIFIED: total $64.80 matches the catalog.",
    "accepted: true",
    "a wrong quote",
    "status: succeeded",
    "verdict: REJECTED: claimed $60.00, expected $64.80.",
    "accepted: false"
  ]);
});
