// Before (LangGraph.js v1): a two-node StateGraph (START -> generateTopic -> writeJoke -> END), each
// node calling a model, for "Graphs, nodes and edges" on
// docs/public-docs/get-started/migrate/from-langgraph.md. time-travel.ts and stream.ts reuse it.
// Written for that page, not copied. Not run by Omega's CI and not type-checked (tsconfig
// excludes before/). API checked on 2026-09-26 against
// https://docs.langchain.com/oss/javascript/langgraph/graph-api and .../langgraph/use-time-travel

import { END, START, StateGraph, StateSchema, type GraphNode } from "@langchain/langgraph";
import { ChatOpenAI } from "@langchain/openai";
import * as z from "zod";

const model = new ChatOpenAI({ model: "gpt-4o-mini" });

const State = new StateSchema({
  subject: z.string(),
  style: z.string(),
  topic: z.string().optional(),
  joke: z.string().optional()
});

const generateTopic: GraphNode<typeof State> = async (state) => {
  const reply = await model.invoke([
    ["system", "Name one topic for a joke about the subject. Reply with the topic only."],
    ["human", state.subject]
  ]);
  return { topic: reply.text };
};

const writeJoke: GraphNode<typeof State> = async (state) => {
  const reply = await model.invoke([
    ["system", "Write a one-line joke."],
    ["human", `Write a ${state.style} about ${state.topic}.`]
  ]);
  return { joke: reply.text };
};

export const builder = new StateGraph(State)
  .addNode("generateTopic", generateTopic)
  .addNode("writeJoke", writeJoke)
  .addEdge(START, "generateTopic")
  .addEdge("generateTopic", "writeJoke")
  .addEdge("writeJoke", END);

export async function main() {
  const graph = builder.compile();
  const state = await graph.invoke({ subject: "ice cream", style: "pun" });
  console.log(state.joke);
  return state;
}
