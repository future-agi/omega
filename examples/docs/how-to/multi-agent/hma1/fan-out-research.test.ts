// "Fan out research": the two researchers and the lookup share one superstep, each researcher is
// offered no tools and sees only the question, the join gets exactly the three results through its
// argument templates, and a failed branch fails the run after the others finish.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, agentStep, createOmega, createProviderFromModel, defineWorkflow, inputStep, outputStep, toolStep, workflowEdge } from "@omega/core";
import { advocate, compileBrief, lookupFacts, main as research, skeptic } from "./fan-out-research.ts";
import { ANSWERS, main as check, MODEL, researcherTurn } from "./fan-out-research-check.ts";
import { withRoutedReplay } from "@omega/core/testing";

const QUESTION = "Should our job queue move from Redis to SQLite?";

test("steps 3 and 4: the branches share superstep 1 and the join runs once all three finish", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withRoutedReplay(MODEL, researcherTurn, () => research());
  assert.equal(run.status, "succeeded");
  const superstep = Object.fromEntries(run.steps.map((step) => [step.nodeId, step.superstep]));
  assert.deepEqual(superstep, { input: 0, advocate: 1, skeptic: 1, facts: 1, brief: 2, final: 3 });

  assert.equal(requests.length, 2, "one model call per researcher; the lookup and the join call no model");
  assert.deepEqual(requests.map((request) => request.view.system).sort(), [advocate.spec.instructions, skeptic.spec.instructions].sort());
  for (const { view } of requests) {
    assert.deepEqual(view.tools, [], "tools: [] offers the researchers no tools");
    assert.deepEqual(view.messages, [{ role: "user", text: QUESTION }]);
  }
});

test("step 2: the lookup gets the question, and the join gets the three results by name", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result: run } = await withRoutedReplay(MODEL, researcherTurn, () => research());
  const facts = run.steps.find((step) => step.nodeId === "facts")!.output as { content: { facts: string[] } };
  assert.deepEqual(facts.content.facts, [
    "SQLite allows one writer at a time per database file.",
    "Redis keeps its data in memory and persists it with snapshots."
  ]);
  const brief = run.steps.find((step) => step.nodeId === "brief")!.output as { name: string; content: { brief: string } };
  assert.equal(brief.name, compileBrief.name);
  assert.equal(run.output, brief.content.brief);
  assert.equal(brief.content.brief.split("\n")[0], `For: ${ANSWERS[advocate.spec.instructions]}`);
  assert.equal(lookupFacts.name, "lookup_facts");
});

test("check that it works: the page's output", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "superstep 0: input",
    "superstep 1: advocate, skeptic, facts",
    "superstep 2: brief",
    "superstep 3: final",
    "status: succeeded",
    [
      "For: SQLite removes a server to run, and queued jobs survive restarts on local disk.",
      "Against: Many workers claiming jobs will queue on SQLite's single write lock.",
      "Fact: SQLite allows one writer at a time per database file.",
      "Fact: Redis keeps its data in memory and persists it with snapshots."
    ].join("\n")
  ]);
});

test("a failed branch fails the run after the other branches finish, and the join never runs", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result: run } = await withRoutedReplay(
    MODEL,
    (view) => (view.system === skeptic.spec.instructions ? { status: 400, message: "bad request" } : researcherTurn(view)),
    () => research()
  );
  assert.equal(run.status, "failed");
  const status = Object.fromEntries(run.steps.map((step) => [step.nodeId, step.status]));
  assert.deepEqual(status, { input: "succeeded", advocate: "succeeded", skeptic: "failed", facts: "succeeded" });
  assert.equal(run.checkpoints.at(-1)?.phase, "failed");
});

test("a workflow's only agent with no tools key is offered every tool the workflow registered", async () => {
  const open = agent({ id: "open", name: "Open", instructions: "Answer.", model: MODEL });
  const flow = defineWorkflow({
    name: "Open researcher",
    outputNodeId: "final",
    steps: [
      inputStep(),
      agentStep("open", open),
      toolStep("facts", lookupFacts, { arguments: { question: "{{input}}" } }),
      toolStep("brief", compileBrief, { arguments: { pro: "a", con: "b", facts: "{{nodes.facts.content.facts}}" } }),
      outputStep("final", { inputFrom: "nodes.brief.content.brief" })
    ],
    edges: [
      workflowEdge("input", "open"),
      workflowEdge("input", "facts"),
      workflowEdge("open", "brief"),
      workflowEdge("facts", "brief"),
      workflowEdge("brief", "final")
    ]
  });
  const { requests } = await withRoutedReplay(MODEL, () => ({ text: "ok" }), () =>
    createOmega({ providers: [createProviderFromModel(MODEL)] }).runWorkflow(flow, QUESTION)
  );
  assert.deepEqual([...requests[0]!.view.tools].sort(), ["compile_brief", "lookup_facts"]);
});

test("with two agents in the run, an agent with no tools key is offered none, and tools: \"all\" every tool", async () => {
  const unlisted = agent({ id: "unlisted", name: "Unlisted", instructions: "Argue for it.", model: MODEL });
  const open = agent({ id: "open", name: "Open", instructions: "Argue against it.", model: MODEL, tools: "all" });
  const flow = defineWorkflow({
    name: "Two researchers",
    outputNodeId: "final",
    steps: [
      inputStep(),
      agentStep("unlisted", unlisted),
      agentStep("open", open),
      toolStep("facts", lookupFacts, { arguments: { question: "{{input}}" } }),
      toolStep("brief", compileBrief, { arguments: { pro: "a", con: "b", facts: "{{nodes.facts.content.facts}}" } }),
      outputStep("final", { inputFrom: "nodes.brief.content.brief" })
    ],
    edges: [
      workflowEdge("input", "unlisted"),
      workflowEdge("input", "open"),
      workflowEdge("input", "facts"),
      workflowEdge("unlisted", "brief"),
      workflowEdge("open", "brief"),
      workflowEdge("facts", "brief"),
      workflowEdge("brief", "final")
    ]
  });
  const { requests } = await withRoutedReplay(MODEL, () => ({ text: "ok" }), () =>
    createOmega({ providers: [createProviderFromModel(MODEL)] }).runWorkflow(flow, QUESTION)
  );
  const offered = Object.fromEntries(requests.map((request) => [request.view.system, [...request.view.tools].sort()]));
  assert.deepEqual(offered, {
    [unlisted.spec.instructions]: [],
    [open.spec.instructions]: ["compile_brief", "lookup_facts"]
  });
});
