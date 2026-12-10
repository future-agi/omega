// ServiceNow: an agent that finds the open priority-1 incidents of one assignment group and adds a work
// note to one. Reads run freely; every write waits for approveTool, which here approves only an internal
// work note and refuses everything else, including the customer-visible comment.
import { createServiceNowTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.SERVICENOW_ACCESS_TOKEN;
  const instance = env.SERVICENOW_INSTANCE;
  if (!token || !instance) throw new Error("Set SERVICENOW_INSTANCE (the name before .service-now.com) and SERVICENOW_ACCESS_TOKEN.");
  const servicenow = createServiceNowTools({ instance, accessToken: token }); // (1)

  const result = await runAgent(
    {
      name: "ServiceDesk",
      instructions: "Find the incidents the user asks about. Add internal work notes only; never write a customer-visible comment.",
      model: "openai:gpt-4o-mini",
      tools: servicenow
    },
    "Find the open priority-1 incidents of the Service Desk group and note on the first one that we are investigating.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "servicenow_add_work_note"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "an internal work note" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
