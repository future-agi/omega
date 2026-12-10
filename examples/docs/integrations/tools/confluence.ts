// The Confluence page's example: an agent finds a page with the Confluence tools and updates it, and the same
// connection loads pages as documents. The write runs only after the approval handler allows it.
import { createConfluenceTools, loadConfluencePages, runAgent, type ConfluenceFetch, type ToolApprovalHandler } from "@omega/core";

// Stands in for your review step: it allows page updates and refuses every other write.
export const approveTool: ToolApprovalHandler = (request) => {
  console.log(`approval asked: ${request.toolName} (${request.risk})`);
  return request.toolName === "confluence_update_page"
    ? { approved: true, reviewerId: "editor" }
    : { approved: false, reason: "Only page updates are allowed." };
};

export async function main(question: string, fetch?: ConfluenceFetch) {
  const token = process.env.CONFLUENCE_API_TOKEN, email = process.env.CONFLUENCE_EMAIL, siteUrl = process.env.CONFLUENCE_SITE_URL;
  if (token === undefined || email === undefined || siteUrl === undefined) throw new Error("Set CONFLUENCE_SITE_URL, CONFLUENCE_EMAIL and CONFLUENCE_API_TOKEN.");
  const connection = { siteUrl, email, token, ...(fetch === undefined ? {} : { fetch }) }; // (1)
  const tools = createConfluenceTools(connection);

  const result = await runAgent(
    {
      name: "Wiki keeper",
      instructions: "Find pages with confluence_search, read them with confluence_get_page, then make the change the user asks for.",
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

  const documents = await loadConfluencePages({ ...connection, spaceId: "456", maxPages: 10 }); // (1)
  for (const document of documents) console.log(`loaded: ${String(document.metadata.title)} (${document.pageContent.length} characters)`);
  return { result, documents };
}

if (process.argv[1] === import.meta.filename) {
  await main("Add a note that the launch moved to March to the Launch plan page.");
}
