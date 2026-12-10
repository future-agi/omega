// How-to "Build an agent from a brief", first step: a paragraph becomes an agent spec, a workflow,
// a first-run eval suite and a simulation scenario. No model is called to do it.
import { OMEGA_BUILDER_TEMPLATES, createAgentBuilderPlanFromBrief } from "@omega/core";

export const BRIEF =
  "Create a research analyst agent that reads public company filings, cites every source it " +
  "uses, and needs approval before it sends anything outside the team.";

export async function main() {
  const plan = createAgentBuilderPlanFromBrief(BRIEF, { id: "filings_analyst", model: "echo" });
  console.log(`category: ${plan.category}, title: ${plan.title}`);
  console.log(`tools: ${plan.tools.join(", ")}`);
  console.log(`skills: ${plan.agent.skills?.join(", ")}`);
  console.log(`guardrails: ${plan.guardrails.join(", ")}`);
  console.log(`memory scopes: ${plan.agent.memory?.scopes?.join(", ")}`);
  console.log(`workflow: ${plan.workflow.nodes.map((node) => node.id).join(" -> ")}`);
  console.log(`first-run stages: ${plan.firstRun.lifecycle?.map((stage) => stage.id).join(", ")}`);
  console.log(`eval cases: ${plan.firstRunEvalSuite.cases.length}, ` +
    `simulation turns: ${plan.firstRunSimulationScenario.turns.length}`);
  console.log(`templates: ${OMEGA_BUILDER_TEMPLATES.map((template) => template.id).join(", ")}`);
  return plan;
}

if (process.argv[1] === import.meta.filename) await main();
