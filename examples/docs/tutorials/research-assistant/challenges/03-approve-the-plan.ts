// Challenge 3 of the research-assistant tutorial: a person approves the plan before any researcher
// runs. The workflow stops at an approval step and waits; resuming it with the person's decision
// researches every part, or none.
import { createInterface } from "node:readline/promises";
import {
  AgentWorkflowRunner,
  agentStep,
  approvalStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  workflowEdge,
  type OmegaAgent
} from "@future-agi/omega-core";
import { QUESTION, liveWeb, researchTools } from "../01-researcher.ts";
import { PARTS, mergeFindings, researcher } from "../02-fan-out.ts";

export interface PlanDecision {
  readonly approved: boolean;
  readonly reason?: string;
}

export function approvedResearchWorkflow(researchers: readonly OmegaAgent[]) {
  const ids = researchers.map((each) => each.spec.id);
  const approved = { path: "output.approved", equals: true };
  return defineWorkflow({
    name: "Research fan-out, plan approved first",
    outputNodeId: "final",
    steps: [
      inputStep(),
      approvalStep("plan", { // (1)
        approvalId: "research-plan",
        reason: `Research these parts: ${Object.values(PARTS).join(" ")}`
      }),
      ...researchers.map((each) => agentStep(each.spec.id, each, { input: "{{input}}" })), // (2)
      toolStep("findings", mergeFindings),
      outputStep("final", { inputFrom: "nodes.findings.content" })
    ],
    edges: [
      workflowEdge("input", "plan"),
      ...ids.map((id) => workflowEdge("plan", id, { kind: "branch", condition: approved })), // (3)
      ...ids.map((id) => workflowEdge(id, "findings")),
      workflowEdge("findings", "final")
    ]
  });
}

/** Ask on the terminal: "y" approves the plan, anything else declines it. */
export async function askOnTheTerminal(parts: readonly string[]): Promise<PlanDecision> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await terminal.question(`Research these parts? (y/n)\n- ${parts.join("\n- ")}\n`);
  terminal.close();
  const approved = answer.trim().toLowerCase() === "y";
  return approved ? { approved: true } : { approved: false, reason: answer };
}

export async function main(
  model = "openai:gpt-6-luna",
  web = liveWeb(),
  decide = askOnTheTerminal
) {
  const tools = researchTools(web);
  const researchers = Object.entries(PARTS).map(([id, part]) => researcher(id, part, model, tools));
  const workflow = approvedResearchWorkflow(researchers);
  const app = createOmega({ providers: [createProviderFromModel(model)], toolConcurrency: 4 });
  const waiting = await app.runWorkflow(workflow, QUESTION); // (4)
  console.log(`before the decision: ${waiting.status}`);

  const decision = await decide(Object.values(PARTS));
  const agents = researchers.map((each) => each.spec);
  const runner = new AgentWorkflowRunner({ runtime: app.runtime, agents }); // (5)
  const run = await runner.resume(
    workflow.workflow,
    { input: QUESTION, metadata: { workflowApprovals: { "research-plan": { ...decision } } } },
    { checkpoint: waiting.checkpoints.at(-1)! }
  );
  console.log(`after the decision: ${run.status}`);
  const findings = (run.output as string[] | null) ?? [];
  if (findings.length === 0) console.log(`nothing researched: ${decision.reason ?? "declined"}`);
  for (const finding of findings) console.log(finding);
  return { waiting, run };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
