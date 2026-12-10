// Datadog: an agent that searches the last 15 minutes of error logs for one service and posts an
// event with the finding. Reads run freely; the event waits for approveTool, which here approves
// event posts and refuses every other write, such as silencing a monitor.
import { createDatadogTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const apiKey = env.DD_API_KEY;
  const applicationKey = env.DD_APP_KEY;
  if (!apiKey || !applicationKey) throw new Error("Set DD_API_KEY and DD_APP_KEY to a Datadog API key and an application key with least privilege.");
  const datadog = createDatadogTools({ apiKey, applicationKey, site: env.DD_SITE ?? "datadoghq.com" }); // (1)

  const result = await runAgent(
    {
      name: "Oncall",
      instructions: "Search the logs before you post. Post one event that states what you found.",
      model: "openai:gpt-4o-mini",
      tools: datadog
    },
    "Search the last 15 minutes of error logs for the checkout service and post an event with what you find.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "datadog_post_event"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "an event is visible and reversible" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
