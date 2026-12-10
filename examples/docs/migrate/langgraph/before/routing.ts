// Before (LangGraph.js v1): a routing function on a conditional edge, for "Conditional edges" on
// docs/public-docs/get-started/migrate/from-langgraph.md. Written for that page, not copied.
// Not run by Omega's CI and not type-checked: examples/docs/tsconfig.json excludes before/.
// API checked on 2026-09-26 against https://docs.langchain.com/oss/javascript/langgraph/graph-api

import { END, START, StateGraph, StateSchema, type GraphNode } from "@langchain/langgraph";
import * as z from "zod";

const State = new StateSchema({ text: z.string(), team: z.string().optional() });

const routeTicket = (state: { text: string }) => {
  if (/refund|invoice|charge/i.test(state.text)) return "billing";
  if (/error|crash/i.test(state.text)) return "tech";
  return "general";
};
const team = (name: string): GraphNode<typeof State> => () => ({ team: name });

export const router = new StateGraph(State)
  .addNode("billing", team("billing"))
  .addNode("tech", team("tech"))
  .addNode("general", team("general"))
  .addConditionalEdges(START, routeTicket, ["billing", "tech", "general"])
  .addEdge("billing", END)
  .addEdge("tech", END)
  .addEdge("general", END)
  .compile();

export async function main() {
  for (const text of ["I was charged twice.", "The app shows an error.", "Do you ship to Oslo?"]) {
    const state = await router.invoke({ text });
    console.log(`${text} -> ${state.team}`);
  }
}
