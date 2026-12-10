import { createGoogleWorkspaceTools, runAgent, type ToolApprovalHandler } from "@omega/core";

/** The host's current Google OAuth access token, such as one your sign-in flow refreshed. */
function googleAccessToken(): string {
  const token = process.env.GOOGLE_ACCESS_TOKEN;
  if (token === undefined) throw new Error("Set GOOGLE_ACCESS_TOKEN to an OAuth access token.");
  return token;
}

/** Summarise unread mail with the read tools. */
export async function main(googleFetch: typeof fetch = fetch) {
  const tools = createGoogleWorkspaceTools({
    getAccessToken: googleAccessToken, // (1)
    tools: ["gmail_search_messages", "gmail_get_message"], // (2)
    fetch: googleFetch,
  });
  const result = await runAgent({
    name: "Inbox",
    instructions: "Find the user's mail with gmail_search_messages, then answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools,
  }, "What unread mail do I have from Alice?");
  console.log(result.content);
  return result;
}

/** Draft a reply; the approval handler decides before Gmail is called. */
export async function draftReply(
  approveTool: ToolApprovalHandler,
  googleFetch: typeof fetch = fetch,
) {
  const tools = createGoogleWorkspaceTools({
    getAccessToken: googleAccessToken,
    tools: ["gmail_create_draft"],
    fetch: googleFetch,
  });
  return runAgent({
    name: "Assistant",
    instructions: "Draft replies with gmail_create_draft. Never send mail.",
    model: "openai:gpt-4o-mini",
    tools,
  }, "Draft a reply to alice@example.com saying the plan looks good.", { approveTool }); // (3)
}

if (process.argv[1] === import.meta.filename) await main();
