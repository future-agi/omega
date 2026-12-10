// Keyless test for cookbook 46. Run: node --test examples/cookbook/46-planner-solver-verifier-team/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { agent, createOmega, defineTeam } from "@omega/core";
import { createModel, createTeamAgents, QUESTION, ROLE_TURNS, runTeam } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const PLAN = "Plan: 1) price the order lines widget x1, gadget x2; 2) apply 8% sales tax to the subtotal.";
const QUOTE = "QUOTE: widget x1 @ $10.00, gadget x2 @ $25.00 | subtotal $60.00 | tax 8% $4.80 | total $64.80";
const userTexts = (request) => request.messages.filter((message) => message.role === "user").map((message) => message.content);
const callsBy = (model, id) => model.requests.filter((request) => request.agent.id === id);
const toolNames = (request) => request.tools.map((schema) => schema.name).sort();

test("defineTeam builds a straight line: input -> planner -> solver -> verifier -> final", async () => {
  const { team } = await runTeam();

  assert.deepEqual(team.nodes.map((node) => [node.id, node.kind]), [
    ["input", "input"],
    ["agent_1_planner", "agent"],
    ["agent_2_solver", "agent"],
    ["agent_3_verifier", "agent"],
    ["final", "output"]
  ]);
  assert.deepEqual(team.edges.map((edge) => `${edge.source}->${edge.target}`), [
    "input->agent_1_planner",
    "agent_1_planner->agent_2_solver",
    "agent_2_solver->agent_3_verifier",
    "agent_3_verifier->final"
  ]);
  // Each later agent reads only the previous agent's content.
  assert.equal(team.nodes[1].config.inputFrom, undefined);
  assert.equal(team.nodes[2].config.inputFrom, "nodes.agent_1_planner.content");
  assert.equal(team.nodes[3].config.inputFrom, "nodes.agent_2_solver.content");
  assert.equal(team.nodes[4].config.inputFrom, "nodes.agent_3_verifier.content");
  // The team protocol is stored as metadata. runWorkflow does not read it.
  assert.equal(team.metadata.omega.framework.communicationProfileId, "purchasing-team-team-protocol");
});

test("the team runs one agent per superstep and the verifier's answer is the output", async () => {
  const { run, model } = await runTeam();

  assert.equal(run.status, "succeeded");
  assert.equal(run.supersteps, 5);
  assert.deepEqual(run.steps.map((step) => [step.nodeId, step.superstep, step.status]), [
    ["input", 0, "succeeded"],
    ["agent_1_planner", 1, "succeeded"],
    ["agent_2_solver", 2, "succeeded"],
    ["agent_3_verifier", 3, "succeeded"],
    ["final", 4, "succeeded"]
  ]);
  assert.equal(run.output, "VERIFIED: total $64.80 matches the catalog.");
  assert.equal(model.calls, 6);
  assert.deepEqual(model.requests.map((request) => request.agent.id), ["planner", "solver", "solver", "solver", "verifier", "verifier"]);
});

test("each agent is shown only the previous agent's answer, never the original question", async () => {
  const { run, model } = await runTeam();
  const [, planner, solver, verifier] = run.steps;

  assert.deepEqual(userTexts(callsBy(model, "planner")[0]), [QUESTION]);
  assert.equal(planner.output.content, PLAN);
  assert.equal(solver.input, PLAN);
  assert.deepEqual(userTexts(callsBy(model, "solver")[0]), [PLAN]);
  assert.equal(solver.output.content, QUOTE);
  assert.equal(verifier.input, QUOTE);
  assert.deepEqual(userTexts(callsBy(model, "verifier")[0]), [QUOTE]);

  for (const request of [...callsBy(model, "solver"), ...callsBy(model, "verifier")]) {
    assert.ok(!JSON.stringify(request.messages).includes(QUESTION), `${request.agent.id} was shown the question`);
  }
});

test("the solver prices the plan with its tools, and the verifier recomputes the total with its own", async () => {
  const { run, model } = await runTeam();
  const [, , solver, verifier] = run.steps;

  assert.deepEqual(solver.output.toolResults.map((call) => [call.name, call.ok, call.content]), [
    [
      "price_lines",
      true,
      {
        lines: [
          { item: "widget", quantity: 1, unitPriceUsd: 10, lineTotalUsd: 10 },
          { item: "gadget", quantity: 2, unitPriceUsd: 25, lineTotalUsd: 50 }
        ],
        subtotalUsd: 60
      }
    ],
    ["apply_tax", true, { amountUsd: 60, ratePercent: 8, taxUsd: 4.8, totalUsd: 64.8 }]
  ]);
  // The arguments came from the plan text and from the price_lines result.
  const [first, second] = callsBy(model, "solver").slice(1).map((request) => request.messages.findLast((message) => message.role === "assistant").toolCalls[0]);
  assert.deepEqual(first.arguments, { lines: [{ item: "widget", quantity: 1 }, { item: "gadget", quantity: 2 }] });
  assert.deepEqual(second.arguments, { amountUsd: 60, ratePercent: 8 });

  assert.deepEqual(verifier.output.toolResults.map((call) => [call.name, call.ok, call.content]), [
    ["check_quote", true, { ok: true, expectedTotalUsd: 64.8, claimedTotalUsd: 64.8 }]
  ]);
});

test("the planner, built with tools: [], is offered no tools; the solver and the verifier only their own", async () => {
  const { model } = await runTeam();

  assert.deepEqual(toolNames(callsBy(model, "planner")[0]), []);
  assert.deepEqual(toolNames(callsBy(model, "solver")[0]), ["apply_tax", "price_lines"]);
  assert.deepEqual(toolNames(callsBy(model, "verifier")[0]), ["check_quote"]);
});

test("a planner with no tools key is offered no tools in this team; with tools: \"all\" it is offered every tool in the app", async () => {
  const runWithPlanner = async (plannerTools) => {
    const model = createModel();
    const agents = createTeamAgents(model);
    const { tools, ...plannerSpec } = agents.planner.spec;
    assert.deepEqual(tools, []);
    const planner = agent(plannerTools === undefined ? plannerSpec : { ...plannerSpec, tools: plannerTools });
    const app = createOmega({ providers: [model], agents: [planner, agents.solver, agents.verifier] });
    const run = await app.runWorkflow(defineTeam({ name: "Purchasing team", agents: [planner, agents.solver, agents.verifier], handoff: "previous" }), QUESTION);
    assert.equal(run.status, "succeeded");
    return { planner, offered: toolNames(callsBy(model, "planner")[0]) };
  };

  const unlisted = await runWithPlanner(undefined);
  assert.equal(unlisted.planner.spec.tools, undefined);
  assert.deepEqual(unlisted.offered, []);

  const open = await runWithPlanner("all");
  assert.equal(open.planner.spec.toolAccess, "all");
  assert.deepEqual(open.offered, ["apply_tax", "ask_agent", "ask_agent_result", "check_quote", "price_lines"]);
});

test("a wrong quote is rejected by the verifier, but the team still reports succeeded", async () => {
  // A solver bug: it reports the subtotal as the total.
  const buggySolver = (request) => {
    const reply = ROLE_TURNS.solver(request);
    return reply.toolCalls?.length ? reply : { content: reply.content.replace(/\| total \$[\d.]+$/, "| total $60.00") };
  };
  const { run } = await runTeam({ model: createModel({ ...ROLE_TURNS, solver: buggySolver }) });

  assert.equal(run.status, "succeeded");
  assert.equal(run.output, "REJECTED: claimed $60.00, expected $64.80.");
  assert.deepEqual(run.steps[3].output.toolResults[0].content, { ok: false, expectedTotalUsd: 64.8, claimedTotalUsd: 60 });
});

test("an agent whose model fails stops the team: status failed, and later agents never run", async () => {
  const failingSolver = () => new Error("solver model unavailable");
  const model = createModel({ ...ROLE_TURNS, solver: failingSolver });
  const { run } = await runTeam({ model });

  assert.equal(run.status, "failed");
  assert.deepEqual(run.steps.map((step) => [step.nodeId, step.status]), [
    ["input", "succeeded"],
    ["agent_1_planner", "succeeded"],
    ["agent_2_solver", "failed"]
  ]);
  assert.match(run.output.error, /solver model unavailable/);
  assert.deepEqual(model.requests.map((request) => request.agent.id), ["planner", "solver"]);
});

test("the team graph carries its agents' tools: runWorkflow on an app without the agents still runs them", async () => {
  const model = createModel();
  const agents = createTeamAgents(model);
  const team = defineTeam({ name: "Purchasing team", agents: [agents.planner, agents.solver, agents.verifier], handoff: "previous" });
  const run = await createOmega({ providers: [model] }).runWorkflow(team, QUESTION);

  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.steps[2].output.toolResults.map((call) => [call.name, call.ok]), [["price_lines", true], ["apply_tax", true]]);
});

test("a JSON copy of the team graph carries no tool code: on an app without the agents, the solver's step fails", async () => {
  const model = createModel();
  const agents = createTeamAgents(model);
  const team = defineTeam({ name: "Purchasing team", agents: [agents.planner, agents.solver, agents.verifier], handoff: "previous" });
  const run = await createOmega({ providers: [model] }).runWorkflow(JSON.parse(JSON.stringify(team)), QUESTION);

  assert.equal(run.status, "failed");
  assert.equal(run.steps.at(-1).nodeId, "agent_2_solver");
  assert.match(run.output.error, /No tool is registered for 'price_lines'/);
});

test("runWorkflow registers the tools of the agents passed in options.agents, so a JSON copy of the graph runs (W-035)", async () => {
  const model = createModel();
  const agents = createTeamAgents(model);
  const team = JSON.parse(JSON.stringify(defineTeam({ name: "Purchasing team", agents: [agents.planner, agents.solver, agents.verifier], handoff: "previous" })));
  const run = await createOmega({ providers: [model] }).runWorkflow(team, QUESTION, { agents: [agents.planner, agents.solver, agents.verifier] });

  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.steps[2].output.toolResults.map((call) => [call.name, call.ok]), [["price_lines", true], ["apply_tax", true]]);
  assert.deepEqual(run.steps[3].output.toolResults.map((call) => [call.name, call.ok]), [["check_quote", true]]);
});

test("node examples/cookbook/46-planner-solver-verifier-team/index.mjs prints each agent's step", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^planner \(superstep 1\): Plan: 1\) price the order lines widget x1, gadget x2/m);
  assert.match(run.stdout, /^solver \(superstep 2\): QUOTE: .* \| total \$64\.80$/m);
  assert.match(run.stdout, /^ {2}tool apply_tax ok=true -> \{"amountUsd":60,"ratePercent":8,"taxUsd":4\.8,"totalUsd":64\.8\}$/m);
  assert.match(run.stdout, /^verifier \(superstep 3\): VERIFIED: total \$64\.80 matches the catalog\.$/m);
  assert.match(run.stdout, /^status: succeeded$/m);
});
