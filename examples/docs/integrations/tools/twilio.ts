// Twilio: an agent that reads the latest inbound texts and sends one reply. Reads run freely; the send
// waits for approveTool, which here approves a message of at most 160 characters and refuses the rest.
import { createTwilioTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const { TWILIO_ACCOUNT_SID: accountSid, TWILIO_API_KEY_SID: username, TWILIO_API_KEY_SECRET: password } = env;
  if (!accountSid || !username || !password) {
    throw new Error("Set TWILIO_ACCOUNT_SID, TWILIO_API_KEY_SID and TWILIO_API_KEY_SECRET (a Twilio API key, not the auth token).");
  }
  const twilio = createTwilioTools({ accountSid, username, password, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Texts",
      instructions: "Read the latest inbound message, then reply to its sender from the number it was sent to, in one short sentence.",
      model: "openai:gpt-4o-mini",
      tools: twilio
    },
    "Reply to the latest text we received.",
    {
      approveTool: (request) => {
        const body = request.arguments.body;
        const approved = request.toolName === "twilio_send_message" && typeof body === "string" && body.length <= 160; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a short reply" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
