// Mixpanel: an agent that reads a week of an event's segmentation and summarizes the trend. Reads run
// freely; every write waits for approveTool, which here approves importing one event and refuses
// everything else, profile deletes included.
import { createMixpanelTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const { MIXPANEL_PROJECT_ID: projectId, MIXPANEL_PROJECT_TOKEN: projectToken, MIXPANEL_SA_USERNAME: username, MIXPANEL_SA_SECRET: secret } = env;
  if (!projectId || !projectToken || !username || !secret) {
    throw new Error("Set MIXPANEL_PROJECT_ID, MIXPANEL_PROJECT_TOKEN, MIXPANEL_SA_USERNAME and MIXPANEL_SA_SECRET to a project id, its token and a service account.");
  }
  const mixpanel = createMixpanelTools({ projectId, projectToken, username, secret }); // (1)

  const result = await runAgent(
    {
      name: "Analyst",
      instructions: "Read the numbers before you summarize them. Record one trend_reviewed event when you finish.",
      model: "openai:gpt-4o-mini",
      tools: mixpanel
    },
    "How did signups trend from 2026-11-01 to 2026-11-07?",
    {
      approveTool: (request) => {
        const approved = request.toolName === "mixpanel_import_events"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "recording one event is allowed" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
