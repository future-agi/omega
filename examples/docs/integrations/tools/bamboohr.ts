// BambooHR: an agent that finds an employee and requests time off for them. Directory and time-off-type
// reads run freely; the request waits for approveTool, which here approves a request of at most five days
// and refuses every other write.
import { createBambooHrTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const { BAMBOOHR_COMPANY_DOMAIN: companyDomain, BAMBOOHR_API_KEY: apiKey } = env;
  if (!companyDomain || !apiKey) throw new Error("Set BAMBOOHR_COMPANY_DOMAIN (the label before .bamboohr.com) and BAMBOOHR_API_KEY.");
  const bamboo = createBambooHrTools({ companyDomain, apiKey, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "People",
      instructions: "Find the employee in the directory and the time-off type before you request time off. Request only what the user asks for.",
      model: "openai:gpt-4o-mini",
      tools: bamboo
    },
    "Request two days of Vacation for the active employee Ava, starting 2026-12-01.",
    {
      approveTool: (request) => {
        const amount = request.arguments.amount;
        const approved = request.toolName === "bamboohr_create_time_off_request"
          && typeof amount === "number" && amount <= 5; // (2) days
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "within the time-off limit" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
