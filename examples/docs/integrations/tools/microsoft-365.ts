import { createMicrosoft365Tools, runAgent, type ToolApprovalHandler } from "@omega/core";

/** The host's current Microsoft Graph access token, such as one your sign-in flow refreshed. */
function graphAccessToken(): string {
  const token = process.env.GRAPH_ACCESS_TOKEN;
  if (token === undefined) throw new Error("Set GRAPH_ACCESS_TOKEN to a Microsoft Graph access token.");
  return token;
}

/** Summarise unread mail with the read tools. */
export async function main(graphFetch: typeof fetch = fetch) {
  const tools = createMicrosoft365Tools({
    getAccessToken: graphAccessToken, // (1)
    tools: ["outlook_search_messages", "outlook_get_message"], // (2)
    fetch: graphFetch,
  });
  const result = await runAgent({
    name: "Inbox",
    instructions: "Find the user's mail with outlook_search_messages, then answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools,
  }, "What unread mail do I have from Alice?");
  console.log(result.content);
  return result;
}

/** Create a calendar event; the approval handler decides before Graph is called. */
export async function scheduleReview(
  approveTool: ToolApprovalHandler,
  graphFetch: typeof fetch = fetch,
) {
  const tools = createMicrosoft365Tools({
    getAccessToken: graphAccessToken,
    tools: ["calendar_create_event"],
    fetch: graphFetch,
  });
  return runAgent({
    name: "Assistant",
    instructions: "Schedule meetings with calendar_create_event.",
    model: "openai:gpt-4o-mini",
    tools,
  }, "Book a one-hour design review on 2026-03-02 at 15:00 UTC.", { approveTool }); // (3)
}

if (process.argv[1] === import.meta.filename) await main();
