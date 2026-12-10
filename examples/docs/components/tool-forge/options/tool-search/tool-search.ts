// Tool search: rank tools by a query, and give the model a tool_search tool so rarely used tools
// can stay out of its tool list until it finds them.
import { createToolSearchTool, searchTools, type SearchableTool } from "@omega/core";

export async function main() {
  const catalog: SearchableTool[] = [ // (1)
    { name: "fetch_log", description: "Fetch the log of a service." },
    { name: "count_errors", description: "Count ERROR lines in a log." },
    { name: "page_oncall", description: "Page the on-call engineer.",
      inputSchema: { type: "object", properties: { message: { type: "string" } } } }
  ];
  const lines = [
    `searchTools("log errors"): ${JSON.stringify(searchTools(catalog, "log errors"))}`, // (2)
    `limit 1: ${JSON.stringify(searchTools(catalog, "log errors", { limit: 1 }))}`
  ];

  const toolSearch = createToolSearchTool(catalog, { // (3)
    description: "Find a tool by what it does. Paging tools load on demand.",
    defaultLimit: 2
  });
  catalog.push({ name: "open_incident", description: "Open an incident for an outage." }); // (4)
  const run = (input: Record<string, unknown>) => toolSearch.execute(input as never, {} as never);
  const found = await run({ query: "page on-call" });
  lines.push(`tool_search({ query: "page on-call" }): ${JSON.stringify(found)}`);
  lines.push(`tool_search({ names: ["open_incident"] }): ${
    JSON.stringify(await run({ names: ["open_incident"] }))}`); // (5)
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
