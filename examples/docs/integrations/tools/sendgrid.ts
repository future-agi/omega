// SendGrid: an agent that picks a dynamic template and sends one email with it. Listing templates runs
// freely; the send waits for approveTool, which here approves one email to one named address that uses a
// template, and refuses everything else.
import { createSendGridTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const apiKey = env.SENDGRID_API_KEY;
  const from = env.SENDGRID_FROM_EMAIL;
  const to = env.SENDGRID_TO_EMAIL;
  if (!apiKey || !from || !to) throw new Error("Set SENDGRID_API_KEY, SENDGRID_FROM_EMAIL (a verified sender) and SENDGRID_TO_EMAIL.");
  const sendgrid = createSendGridTools({ apiKey, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Welcomer",
      instructions: "Pick the welcome template from the list, then send one email with it. Send nothing else.",
      model: "openai:gpt-4o-mini",
      tools: sendgrid
    },
    `Send the welcome email to ${to} from ${from}, using the template named Welcome.`,
    {
      approveTool: (request) => {
        const recipients = request.arguments.to;
        const approved = request.toolName === "sendgrid_send_email"
          && Array.isArray(recipients) && recipients.length === 1 && recipients[0] === to
          && typeof request.arguments.templateId === "string"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "one templated email to the named address" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
