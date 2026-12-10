// Zoom: an agent that checks the day's meetings and schedules a follow-up. The read runs freely; the new
// meeting waits for approveTool, which here approves a meeting of at most an hour and refuses every other write.
import { createZoomTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.ZOOM_ACCESS_TOKEN;
  if (!token) throw new Error("Set ZOOM_ACCESS_TOKEN to a Zoom OAuth access token with the meeting:read and meeting:write scopes.");
  const zoom = createZoomTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Scheduler",
      instructions: "Look at the upcoming meetings before you schedule one. Do not double-book.",
      model: "openai:gpt-4o-mini",
      tools: zoom
    },
    "Schedule a 30 minute follow-up called Roadmap review on May 3 at 09:00 UTC.",
    {
      approveTool: (request) => {
        const duration = request.arguments.duration;
        const approved = request.toolName === "zoom_create_meeting" && typeof duration === "number" && duration <= 60; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a short meeting" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
