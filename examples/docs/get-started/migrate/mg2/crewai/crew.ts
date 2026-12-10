// Migrate from CrewAI, "After (Omega)": the quickstart's research crew, plus a reporting task that
// reads the research task's output. A workflow with one agent step per task, run in order.
import {
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep
} from "@omega/core";

const model = "openai:gpt-4o-mini";
const researcher = {
  id: "researcher",
  name: "Senior Data Researcher",
  instructions: [ // (1)
    "Role: Senior Data Researcher.",
    "Goal: Uncover cutting-edge developments in the topic you are given.",
    "Backstory: You find the most relevant information and present it clearly and concisely."
  ].join("\n"),
  model,
  tools: [] // (2)
};
const analyst = {
  id: "reporting_analyst",
  name: "Reporting Analyst",
  instructions: [
    "Role: Reporting Analyst.",
    "Goal: Create detailed reports based on research findings.",
    "Backstory: You turn complex data into clear reports that others can act on."
  ].join("\n"),
  model,
  tools: []
};

export const crew = defineWorkflow({
  name: "Latest AI developments",
  steps: [
    inputStep(),
    agentStep("research_task", researcher, {
      input: "Research {{input.topic}}. Expected output: 3 bullet points about it." // (3)
    }),
    agentStep("reporting_task", analyst, {
      input: "Expand each point into a report section on {{input.topic}}:\n" +
        "{{nodes.research_task.content}}" // (4)
    }),
    outputStep("final", { inputFrom: "nodes.reporting_task.content" })
  ]
});

export async function main() {
  const app = createOmega({ providers: [createProviderFromModel(model)] });
  const run = await app.runWorkflow(crew, { topic: "AI agents" }); // (5)
  console.log(`${run.status}: ${run.steps.map((step) => step.nodeId).join(" -> ")}`);
  console.log(run.output);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
