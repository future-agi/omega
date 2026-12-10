// Before (LangGraph.js v1): read a thread's checkpoint history, pick the checkpoint before a node,
// fork it with changed state and run from there, for "Time travel" on
// docs/public-docs/get-started/migrate/from-langgraph.md. Written for that page, not copied.
// Not run by Omega's CI and not type-checked: examples/docs/tsconfig.json excludes before/.
// API checked on 2026-09-26 against
// https://docs.langchain.com/oss/javascript/langgraph/use-time-travel

import { MemorySaver } from "@langchain/langgraph";
import { builder } from "./joke-graph.ts";

export async function main() {
  const graph = builder.compile({ checkpointer: new MemorySaver() });
  const config = { configurable: { thread_id: "jokes-1" } };
  const original = await graph.invoke({ subject: "ice cream", style: "pun" }, config);

  const history = await Array.fromAsync(graph.getStateHistory(config));
  const beforeJoke = history.find((snapshot) => snapshot.next.includes("writeJoke"))!;
  const forkConfig = await graph.updateState(beforeJoke.config, { style: "limerick" });
  const fork = await graph.invoke(null, forkConfig);

  console.log(`original: ${original.joke}`);
  console.log(`fork: ${fork.joke}`);
  return { original, fork };
}
