// Help Scout: an agent that reads the active conversations in one mailbox, reads the newest conversation's threads,
// adds an internal note and, after approval, sends a customer-visible reply that sets the status to pending.
// Reads run freely; every write waits for approveTool, which here approves a note and a pending reply only.
import { createHelpScoutTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.HELP_SCOUT_ACCESS_TOKEN;
  const mailboxId = env.HELP_SCOUT_MAILBOX_ID;
  if (!token || !mailboxId) throw new Error("Set HELP_SCOUT_ACCESS_TOKEN and HELP_SCOUT_MAILBOX_ID.");
  const helpScout = createHelpScoutTools({ accessToken: token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Support",
      instructions: "Read the newest active conversation, note what you found, then reply and set the status to pending.",
      model: "openai:gpt-4o-mini",
      tools: helpScout
    },
    `List the active conversations in mailbox ${mailboxId}, read the newest one, note it internally and reply to the customer.`,
    {
      approveTool: (request) => {
        const approved = request.toolName === "help_scout_add_note"
          || (request.toolName === "help_scout_reply_conversation" && request.arguments.status === "pending"); // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "an allowed write" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
