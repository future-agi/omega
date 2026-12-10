// Mailchimp: an agent that looks up a member and tags them. Reads run freely; every write waits for
// approveTool, which here approves tagging and refuses everything else, such as sending a campaign.
import { createMailchimpTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const apiKey = env.MAILCHIMP_API_KEY;
  const serverPrefix = env.MAILCHIMP_SERVER_PREFIX;
  if (!apiKey || !serverPrefix) throw new Error("Set MAILCHIMP_API_KEY and MAILCHIMP_SERVER_PREFIX (for example us21).");
  const mailchimp = createMailchimpTools({ apiKey, serverPrefix }); // (1)

  const result = await runAgent(
    {
      name: "Marketing",
      instructions: "Look the member up before you change anything. Tag only the member the user names.",
      model: "openai:gpt-4o-mini",
      tools: mailchimp
    },
    "Find ada@example.com in audience a1b2c3d4e5 and tag her 'vip'.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "mailchimp_tag_member"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "tagging is allowed" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
