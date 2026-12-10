// Calendly: an agent that lists this week's scheduled events and then creates a single-use scheduling
// link for one event type. Reads run freely; writes wait for approveTool, which here approves the link
// and refuses a cancellation, because Calendly emails the invitees of a cancelled event.
import { createCalendlyTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.CALENDLY_TOKEN;
  if (!token) throw new Error("Set CALENDLY_TOKEN to a Calendly personal access token.");
  const calendly = createCalendlyTools({ token }); // (1)

  const result = await runAgent(
    {
      name: "Scheduler",
      instructions: "List the events before you create a link. Create a link only when the user asks for one.",
      model: "openai:gpt-4o-mini",
      tools: calendly
    },
    "What is on my calendar between 2026-11-16 and 2026-11-22? Then send me a single-use link for event type 5.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "calendly_create_scheduling_link"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a single-use link" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
