// The handoffs-and-teams page, live: the smallest example's handoff and the two-agent team, run on a
// real model instead of recorded replies. It checks what the page promises: the triage model calls
// omega_handoff, app.run routes the next hop to billing, and a team passes the planner's answer to
// the writer.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/orchestration/handoffs-and-teams/handoffs.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega, defineTeam } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";

const live = liveModel();

test("a real model hands a billing question to billing", { skip: live.skip }, async () => {
  const triage = agent({
    id: "triage",
    name: "Triage desk",
    instructions: "Hand billing questions to billing. Answer anything else yourself.",
    model: live.id!,
    tools: [],
    handoffs: ["billing"]
  });
  const billing = agent({
    id: "billing",
    name: "Billing",
    instructions: "Answer billing questions in one sentence. Promise a refund of the duplicate charge.",
    model: live.id!,
    tools: []
  });
  const app = createOmega({ providers: [live.provider!], agents: [triage, billing] });

  const result = await app.run("triage", "I was charged twice for March.", { maxHandoffs: 1 });

  const chain = result.metadata?.handoffChain as string[];
  liveLog(`model: ${live.label}`);
  liveLog(`route: ${chain.join(" -> ")}`);
  liveLog(`answer: ${liveText(result.content)}`);
  assert.deepEqual(chain, ["triage", "billing"]);
  assert.match(liveText(result.content), /refund|charge/i);
});

test("a real-model team passes the planner's answer to the writer", { skip: live.skip }, async () => {
  const planner = agent({
    id: "planner",
    name: "Planner",
    instructions: "List the facts a changelog entry needs, one per line.",
    model: live.id!,
    tools: []
  });
  const writer = agent({
    id: "writer",
    name: "Writer",
    instructions: "Write a one-line changelog entry from the facts you are given.",
    model: live.id!,
    tools: []
  });
  const team = defineTeam({ name: "Changelog team", agents: [planner, writer] });
  const app = createOmega({ providers: [live.provider!], agents: [planner, writer] });

  const run = await app.runWorkflow(team, "Release 2.4.0 fixes the retry loop in upload().");

  liveLog(`model: ${live.label}`);
  liveLog(`steps: ${run.steps.map((step) => `${step.nodeId}=${step.status}`).join(", ")}`);
  liveLog(`output: ${JSON.stringify(run.output)}`);
  assert.equal(run.status, "succeeded");
  // defineTeam names each agent's step agent_<n>_<agent id>.
  const agentSteps = run.steps.filter((step) => step.kind === "agent").map((step) => step.nodeId);
  assert.deepEqual(agentSteps, ["agent_1_planner", "agent_2_writer"]);
  assert.match(JSON.stringify(run.output), /2\.4\.0|upload|retry/i);
});
