// Before (LangGraph.js v1): two nodes that run in parallel from START, and a node that waits for
// both, with a reducer that collects their results, for "Parallel branches" on
// docs/public-docs/get-started/migrate/from-langgraph.md. Written for that page, not copied.
// Not run by Omega's CI and not type-checked: examples/docs/tsconfig.json excludes before/.
// API checked on 2026-09-26 against https://docs.langchain.com/oss/javascript/langgraph/use-graph-api
// and https://docs.langchain.com/oss/javascript/langgraph/graph-api

import {
  END,
  ReducedValue,
  START,
  StateGraph,
  StateSchema,
  type GraphNode
} from "@langchain/langgraph";
import * as z from "zod";

const State = new StateSchema({
  city: z.string(),
  findings: new ReducedValue(z.array(z.string()).default(() => []), {
    reducer: (current, update) => current.concat(update)
  }),
  plan: z.string().optional()
});

const weather: GraphNode<typeof State> = (state) => ({
  findings: [`${state.city}: sunny, 24 degrees`]
});
const events: GraphNode<typeof State> = (state) => ({
  findings: [`${state.city}: fado at 21:00`]
});
const plan: GraphNode<typeof State> = (state) => ({ plan: state.findings.join(" | ") });

export const tripPlan = new StateGraph(State)
  .addNode("weather", weather)
  .addNode("events", events)
  .addNode("plan", plan)
  .addEdge(START, "weather")
  .addEdge(START, "events")
  .addEdge("weather", "plan")
  .addEdge("events", "plan")
  .addEdge("plan", END)
  .compile();

export async function main() {
  const state = await tripPlan.invoke({ city: "Lisbon" });
  console.log(state.plan);
  return state;
}
