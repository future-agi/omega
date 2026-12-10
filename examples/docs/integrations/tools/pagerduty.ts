// PagerDuty: an agent that lists the triggered incidents and acknowledges one with a note. Reads run freely;
// every write waits for approveTool, which here approves acknowledgements and notes and refuses the rest.
import { createPagerDutyTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const apiKey = env.PAGERDUTY_API_KEY;
  const fromEmail = env.PAGERDUTY_FROM_EMAIL;
  if (!apiKey || !fromEmail) throw new Error("Set PAGERDUTY_API_KEY and PAGERDUTY_FROM_EMAIL (the email of a PagerDuty user).");
  const pagerduty = createPagerDutyTools({ apiKey, fromEmail }); // (1)

  const result = await runAgent(
    {
      name: "Responder",
      instructions: "List the triggered incidents, then acknowledge the newest one and leave a note saying you are looking into it.",
      model: "openai:gpt-4o-mini",
      tools: pagerduty
    },
    "Acknowledge the newest triggered incident and add a note.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "pagerduty_add_note"
          || (request.toolName === "pagerduty_update_incident" && request.arguments.status === "acknowledged"); // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "acknowledging and noting are allowed" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
