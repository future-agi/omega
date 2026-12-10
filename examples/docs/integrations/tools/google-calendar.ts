// `createGoogleCalendarTools` comes from the @omega/core package root.
import { runAgent, type ToolApprovalHandler } from "@omega/core";
import { createGoogleCalendarTools } from "@omega/core";

/** The host's current Google OAuth access token, such as one your sign-in flow refreshed. */
function googleAccessToken(): string {
  const token = process.env.GOOGLE_ACCESS_TOKEN;
  if (token === undefined) throw new Error("Set GOOGLE_ACCESS_TOKEN to an OAuth access token.");
  return token;
}

/** Answer a scheduling question with the read tools. */
export async function main(googleFetch: typeof fetch = fetch) {
  const tools = createGoogleCalendarTools({
    getAccessToken: googleAccessToken, // (1)
    tools: ["calendar_current_time", "calendar_list_events"], // (2)
    fetch: googleFetch,
  });
  const result = await runAgent({
    name: "Scheduler",
    instructions: "Find the user's events with calendar_list_events, then answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools,
  }, "What is on my calendar on 20 November 2026?");
  console.log(result.content);
  return result;
}

/** Book a meeting; the approval handler decides before Google is called. */
export async function bookMeeting(
  approveTool: ToolApprovalHandler,
  googleFetch: typeof fetch = fetch,
) {
  const tools = createGoogleCalendarTools({
    getAccessToken: googleAccessToken,
    tools: ["calendar_create_event"],
    sendUpdates: "none", // (3)
    fetch: googleFetch,
  });
  return runAgent({
    name: "Scheduler",
    instructions: "Book meetings with calendar_create_event.",
    model: "openai:gpt-4o-mini",
    tools,
  }, "Book a 30 minute sync with team@example.com on 20 November 2026 at 10:00 UTC.", { approveTool }); // (4)
}

if (process.argv[1] === import.meta.filename) await main();
