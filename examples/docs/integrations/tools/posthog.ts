// PostHog: an agent that runs a HogQL query for daily signups, records that it did, and summarizes the
// numbers. Reads run freely; every write waits for approveTool, which here approves capturing an event
// and refuses everything else.
import { createPostHogTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const apiKey = env.POSTHOG_PERSONAL_API_KEY;
  const projectId = env.POSTHOG_PROJECT_ID;
  const projectApiKey = env.POSTHOG_PROJECT_API_KEY;
  if (!apiKey || !projectId || !projectApiKey) {
    throw new Error("Set POSTHOG_PERSONAL_API_KEY, POSTHOG_PROJECT_ID and POSTHOG_PROJECT_API_KEY.");
  }
  const posthog = createPostHogTools({ apiKey, projectId, projectApiKey, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Growth analyst",
      instructions: "Query PostHog with HogQL. After you report numbers, capture one weekly_signups_reported event for distinct id analyst-agent.",
      model: "openai:gpt-4o-mini",
      tools: posthog
    },
    "How many people signed up each day this week?",
    {
      approveTool: (request) => {
        const approved = request.toolName === "posthog_capture_event"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "an event is low impact" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
