// Sample `research-team` (STUDIO-10X §6.2.1): a team of three agents on the house model.
//
//   input -> numbers  (agent "Numbers researcher": reads acme_numbers, then reports what it found) --+
//         -> policies (agent "Policy researcher": reads acme_docs, then reports what it found) -------+-> writer -> final
//
// The two researchers run side by side (one superstep), each in its own model -> tool -> model loop; the writer runs
// once both are done and answers from what they found. Their tools only read fictional Acme data (research-data.ts).
// The graph is declared as a team (kind `team` in omega.studio.json). Each step names its agent by id and the
// workflow carries the agents, so Studio's settings can change any of the three (model, instructions, tools).

import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge } from "@omega/core";
import { HOUSE_MODEL, houseModel } from "./house-model.ts";
import { acmeDocs, acmeNumbers } from "./research-data.ts";

const ACME = "Acme is a fictional online shop; everything you read about it is sample data.";

export const numbersResearcher = agent({
  id: "numbers-researcher",
  name: "Numbers researcher",
  description: "Finds the numbers that bear on the question.",
  model: HOUSE_MODEL,
  instructions: `${ACME} Find the numbers that bear on the question. Call acme_numbers once with the metric names you need ` +
    "(an empty list returns them all), then report three to five facts, each with its number and metric name. No advice.",
  memory: false,
  tools: [acmeNumbers]
});

export const policyResearcher = agent({
  id: "policy-researcher",
  name: "Policy researcher",
  description: "Finds what Acme's policies and tickets say.",
  model: HOUSE_MODEL,
  instructions: `${ACME} Find what Acme's policies and support tickets say about the question. Call acme_docs once with the ` +
    "topics you need, then report three to five facts, each naming the page it came from. No advice.",
  memory: false,
  tools: [acmeDocs]
});

export const writer = agent({
  id: "writer",
  name: "Writer",
  description: "Answers from what both researchers found.",
  model: HOUSE_MODEL,
  instructions: `${ACME} Answer the question from the two researchers' findings only: a one-line answer, then three short ` +
    "reasons with the numbers or pages they rest on, then one risk. Say which researcher each fact came from. Under 150 words.",
  memory: false,
  tools: []
});

const research = defineWorkflow({
  id: "research-team",
  name: "Research team",
  description: "Two agents gather Acme's numbers and policies in parallel; a third writes.",
  steps: [
    inputStep("input"),
    agentStep("numbers", numbersResearcher, { label: "Numbers researcher", input: "{{input.question}}" }),
    agentStep("policies", policyResearcher, { label: "Policy researcher", input: "{{input.question}}" }),
    agentStep("writer", writer, {
      label: "Writer",
      input: "Question: {{input.question}}\n\nNumbers researcher found:\n{{nodes.numbers.content}}\n\n" +
        "Policy researcher found:\n{{nodes.policies.content}}"
    }),
    outputStep("final", { label: "Answer", inputFrom: "nodes.writer.content" })
  ],
  edges: [
    workflowEdge("input", "numbers"),
    workflowEdge("input", "policies"),
    workflowEdge("numbers", "writer"),
    workflowEdge("policies", "writer"),
    workflowEdge("writer", "final")
  ]
});

/** The team: its graph and the three agents it carries. */
export const team = research;

/** The app the team runs on: the house model and the two read-only tools. Nothing here asks a person. */
export const app = createOmega({ providers: [houseModel()], tools: [acmeNumbers, acmeDocs], trace: new InMemoryTraceSink() });
