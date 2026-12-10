// Okta: an agent that finds a user by email and adds the user to a group. Reads run freely; every write
// waits for approveTool, which here approves adding a user to the one group named below and refuses
// everything else.
import { createOktaTools, runAgent } from "@omega/core";

const ENGINEERING = "00g1emaKYZTWRYYRRTSK";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.OKTA_API_TOKEN;
  const org = env.OKTA_ORG;
  if (!token || !org) throw new Error("Set OKTA_ORG to your org's host label (acme for acme.okta.com) and OKTA_API_TOKEN to an API token.");
  const okta = createOktaTools({ org, apiToken: token }); // (1)

  const result = await runAgent(
    {
      name: "Directory",
      instructions: "Find the user first. Change group membership only as asked.",
      model: "openai:gpt-4o-mini",
      tools: okta
    },
    `Add jane@example.com to the Engineering group (${ENGINEERING}).`,
    {
      approveTool: (request) => {
        const approved = request.toolName === "okta_add_user_to_group" && request.arguments.groupId === ENGINEERING; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "the Engineering group only" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
