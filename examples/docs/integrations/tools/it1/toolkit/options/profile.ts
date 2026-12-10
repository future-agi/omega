// FullAccessToolkitOptions: `fullAccess`, `enableForge`, `enableCompose`, `enableToolSearch`,
// `extraTools` and `forgedToolStore` decide which tools the toolkit holds.
import { createFullAccessAgentToolkit, InMemoryForgedToolStore, tool } from "@omega/core";

const lookupCustomer = tool({
  name: "lookup_customer",
  description: "Look a customer up by id in the CRM.",
  inputSchema: { id: "string" },
  annotations: { readOnly: true },
  execute: ({ id }: { id: string }) => ({ id, name: "Ada Lovelace" })
});

export async function main() {
  const lean = createFullAccessAgentToolkit({
    fullAccess: false, // (1) each tool keeps its own approval policy
    enableForge: false, // (2)
    enableCompose: false,
    extraTools: [lookupCustomer] // (3)
  });
  const search = lean.registry.get("tool_search")!; // (4)
  const found = await search.execute({ query: "customer crm", limit: 1 }, {} as never);

  const team = createFullAccessAgentToolkit({
    fullAccess: false,
    forgedToolStore: new InMemoryForgedToolStore(), // (5)
    enableToolSearch: false // (6)
  });
  return { lean: lean.tools.map((t) => t.name), found, team: team.tools.map((t) => t.name) };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
