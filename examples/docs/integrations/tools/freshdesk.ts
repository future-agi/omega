// Freshdesk: an agent that finds urgent open tickets and leaves a private note on one. Reads run freely;
// every write waits for approveTool, which here approves only a private note and refuses everything else.
import { createFreshdeskTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const key = env.FRESHDESK_API_KEY;
  const domain = env.FRESHDESK_DOMAIN;
  if (!key || !domain) throw new Error("Set FRESHDESK_DOMAIN (the subdomain) and FRESHDESK_API_KEY.");
  const freshdesk = createFreshdeskTools({ domain, apiKey: key }); // (1)

  const result = await runAgent(
    {
      name: "Support",
      instructions: "Find the tickets the user asks about. Add notes as private notes only.",
      model: "openai:gpt-4o-mini",
      tools: freshdesk
    },
    "Find the open urgent tickets and note on the first one that support is looking into it.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "freshdesk_add_note" && request.arguments.private !== false; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a private note" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
