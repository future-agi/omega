// The Notion page's example: an agent finds a page with the Notion tools and adds a page under it.
// The write runs only after the approval handler allows it.
import { createNotionTools, runAgent, type NotionFetch, type ToolApprovalHandler } from "@omega/core";

// Stands in for your review step: it allows new pages and refuses every other write.
export const approveTool: ToolApprovalHandler = (request) => {
  console.log(`approval asked: ${request.toolName} (${request.risk})`);
  return request.toolName === "notion_create_page"
    ? { approved: true, reviewerId: "editor" }
    : { approved: false, reason: "Only new pages are allowed." };
};

export async function main(question: string, fetch?: NotionFetch) {
  const token = process.env.NOTION_TOKEN;
  if (token === undefined) throw new Error("Set NOTION_TOKEN to a Notion integration token.");
  const tools = createNotionTools({
    token, // (1)
    ...(fetch === undefined ? {} : { fetch })
  });

  const result = await runAgent(
    {
      name: "Notes keeper",
      instructions: "Find pages with notion_search, then make the change the user asks for.",
      model: "openai:gpt-4o-mini",
      tools
    },
    question,
    { approveTool } // (1)
  );
  for (const call of result.toolResults) {
    console.log(`${call.name}: ${call.ok ? "done" : call.error}`); // (2)
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) {
  await main("Add a page called Launch notes under the Launch plan page.");
}
