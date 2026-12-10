// OmegaWorkflowRunOptions.nodeCache: a SQLite-backed node cache keeps a cached step's output across
// restarts, and any process that opens the same database file shares it.
import { DatabaseSync } from "node:sqlite";
import { createOmega, defineWorkflow, inputStep, outputStep, sqliteWorkflowNodeCache, tool, toolStep } from "@omega/core";

export async function main(file = ":memory:") {
  const database = new DatabaseSync(file); // (1)
  let lookups = 0;
  const lookup = tool({
    name: "lookup_rate",
    description: "Look up an exchange rate.",
    inputSchema: { type: "object", properties: { currency: { type: "string" } } },
    execute: (input: { currency?: string }) => ({ currency: input.currency ?? "", rate: 1.1, lookup: ++lookups })
  });
  const flow = defineWorkflow({
    id: "rates",
    name: "Rates",
    steps: [
      inputStep(),
      toolStep("rate", lookup, { cache: { ttlMs: 60_000 } }), // (2)
      outputStep("final", { inputFrom: "nodes.rate.content" })
    ]
  });

  const nodeCache = sqliteWorkflowNodeCache(database, { namespace: "rates" }); // (3)
  const first = await createOmega().runWorkflow(flow, { currency: "EUR" }, { nodeCache });
  const second = await createOmega().runWorkflow(flow, { currency: "EUR" }, { nodeCache }); // (4)
  database.close();
  return { first, second, lookups };
}

if (process.argv[1] === import.meta.filename) await main();
