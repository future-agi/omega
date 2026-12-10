// Before (LangGraph.js v1): interrupt() in a node, a checkpointer and a thread_id, then a resume
// with Command, for "Interrupts and checkpointers" on
// docs/public-docs/get-started/migrate/from-langgraph.md. Written for that page, not copied.
// Not run by Omega's CI and not type-checked: examples/docs/tsconfig.json excludes before/.
// API checked on 2026-09-26 against https://docs.langchain.com/oss/javascript/langgraph/interrupts

import {
  Command,
  END,
  interrupt,
  MemorySaver,
  START,
  StateGraph,
  StateSchema,
  type GraphNode
} from "@langchain/langgraph";
import * as z from "zod";

const State = new StateSchema({
  to: z.string(),
  approved: z.boolean().optional(),
  sent: z.boolean().optional()
});

const approve: GraphNode<typeof State> = () => ({
  approved: interrupt("Do you approve this action?")
});
const send: GraphNode<typeof State> = () => ({ sent: true });

export const graph = new StateGraph(State)
  .addNode("approve", approve)
  .addNode("send", send)
  .addEdge(START, "approve")
  .addConditionalEdges("approve", (state) => (state.approved ? "send" : END), ["send", END])
  .addEdge("send", END)
  .compile({ checkpointer: new MemorySaver() });

export async function main() {
  const config = { configurable: { thread_id: "thread-1" } };
  const waiting = await graph.invoke({ to: "alex@example.com" }, config);
  console.log(`waiting: ${JSON.stringify(waiting.__interrupt__)}`);

  const done = await graph.invoke(new Command({ resume: true }), config);
  console.log(`sent to ${done.to}: ${done.sent}`);
  return { waiting, done };
}
