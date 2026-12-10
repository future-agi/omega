// Intercom: an agent that reads a customer conversation and leaves an internal note for the team. The read runs freely;
// the reply waits for approveTool, which here approves internal notes and refuses a message to the customer.
import { createIntercomTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const { INTERCOM_ACCESS_TOKEN: token, INTERCOM_ADMIN_ID: adminId } = env;
  if (!token || !adminId) throw new Error("Set INTERCOM_ACCESS_TOKEN and INTERCOM_ADMIN_ID.");
  const intercom = createIntercomTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Support",
      instructions: `Read the conversation first. You act as admin ${adminId}. Leave internal notes; do not message the customer.`,
      model: "openai:gpt-4o-mini",
      tools: intercom
    },
    "Summarise conversation 123456 for the team in an internal note.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "intercom_reply" && request.arguments.type === "note"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "an internal note" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
