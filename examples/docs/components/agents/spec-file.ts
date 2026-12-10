// An agent kept as a JSON file: parseAgentSpec checks it, and the app registers the tool it names.
// `omega validate --spec` runs the same check from the command line.
import { readFile } from "node:fs/promises";
import { createOmega, createProviderFromModel, parseAgentSpec, tool } from "@omega/core";

export async function main(specFile = new URL("./order-support.agent.json", import.meta.url)) {
  const spec = parseAgentSpec(JSON.parse(await readFile(specFile, "utf8"))); // (1)

  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({
      orderId,
      status: "shipped",
      eta: "2 October"
    })
  });
  const app = createOmega({
    providers: [createProviderFromModel(spec.model)], // (2)
    tools: [lookupOrder], // (3)
    agents: [spec]
  });
  return app.run("Where is order A-1042?");
}

if (process.argv[1] === import.meta.filename) await main();
