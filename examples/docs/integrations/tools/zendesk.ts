// Zendesk: an agent that finds a customer's open ticket and replies to it. The search runs freely; the reply
// waits for approveTool, which here approves an internal note or a short public reply and refuses every other write.
import { runAgent, createZendeskTools } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const { ZENDESK_SUBDOMAIN: subdomain, ZENDESK_EMAIL: email, ZENDESK_API_TOKEN: token } = env;
  if (!subdomain || !email || !token) throw new Error("Set ZENDESK_SUBDOMAIN, ZENDESK_EMAIL and ZENDESK_API_TOKEN.");
  const zendesk = createZendeskTools({ subdomain, email, token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Support",
      instructions: "Find the ticket first. Say whether a comment is public or an internal note, and prefer an internal note.",
      model: "openai:gpt-4o-mini",
      tools: zendesk
    },
    "Ada reported a printer fire in ticket 35436. Add an internal note that the vendor has been called.",
    {
      approveTool: (request) => {
        const body = request.arguments.body;
        const approved = request.toolName === "zendesk_add_comment"
          && (request.arguments.public === false || (typeof body === "string" && body.length <= 300)); // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a note or a short reply" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
