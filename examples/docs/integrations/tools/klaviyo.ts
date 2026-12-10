// Klaviyo: an agent that finds a profile by email and subscribes it to a list. The read runs freely; the
// subscription waits for approveTool, which here approves a subscription of at most ten addresses.
import { createKlaviyoTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const key = env.KLAVIYO_PRIVATE_KEY;
  if (!key) throw new Error("Set KLAVIYO_PRIVATE_KEY to a private API key with the scopes the agent needs.");
  const klaviyo = createKlaviyoTools({ apiKey: key, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Marketing",
      instructions: "Find the profile first. Subscribe only the address the user names, and only to the list they name.",
      model: "openai:gpt-4o-mini",
      tools: klaviyo
    },
    "Subscribe ada@example.com to the newsletter list L1001. She agreed to marketing email.",
    {
      approveTool: (request) => {
        const emails = request.arguments.emails;
        const approved = request.toolName === "klaviyo_subscribe_to_list"
          && Array.isArray(emails) && emails.length <= 10; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a small subscription" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
