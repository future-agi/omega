// A LangGraph StateGraph (START -> generateTopic -> writeJoke -> END) as a workflow. Each node that
// calls a model is an agent step; the edges run the steps in order. Instead of shared state channels,
// a step reads the run's input and earlier steps' outputs through {{...}} templates.
import {
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep
} from "@omega/core";

const model = "openai:gpt-4o-mini";

export const jokeGraph = defineWorkflow({
  name: "Joke",
  steps: [
    inputStep(), // (1)
    agentStep("topic", {
      id: "topic-writer",
      name: "Topic writer",
      instructions: "Name one topic for a joke about the subject. Reply with the topic only.",
      model,
      tools: []
    }, { input: "{{input.subject}}", inline: true }), // (2)
    agentStep("joke", {
      id: "joke-writer",
      name: "Joke writer",
      instructions: "Write a one-line joke.",
      model,
      tools: []
    }, { input: "Write a {{input.style}} about {{nodes.topic.content}}.", inline: true }), // (3)
    outputStep("final", { inputFrom: "nodes.joke.content" }) // (4)
  ]
});

export async function main() {
  const app = createOmega({ providers: [createProviderFromModel(model)] });
  const run = await app.runWorkflow(jokeGraph, { subject: "ice cream", style: "pun" }); // (5)
  console.log(`${run.status}: ${run.steps.map((step) => step.nodeId).join(" -> ")}`);
  console.log(run.output);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
