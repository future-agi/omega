// Before (LangGraph.js v1): stream the update each node returns, for "Streaming" on
// docs/public-docs/get-started/migrate/from-langgraph.md. Written for that page, not copied.
// Not run by Omega's CI and not type-checked: examples/docs/tsconfig.json excludes before/.
// API checked on 2026-09-26 against https://docs.langchain.com/oss/javascript/langgraph/streaming

import { builder } from "./joke-graph.ts";

export async function main() {
  const graph = builder.compile();
  const updates: string[] = [];
  const stream = await graph.stream(
    { subject: "ice cream", style: "pun" },
    { streamMode: "updates" }
  );
  for await (const chunk of stream) {
    for (const [node, update] of Object.entries(chunk)) {
      updates.push(`${node}: ${JSON.stringify(update)}`);
    }
  }
  for (const update of updates) console.log(update);
  return updates;
}
