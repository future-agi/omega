// Sentry: an agent lists the newest unresolved issues and then asks to resolve one. Listing runs freely; the
// update waits for approveTool, which here approves a status change to "resolved" and refuses everything else.
import { createSentryTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.SENTRY_AUTH_TOKEN;
  const organization = env.SENTRY_ORG;
  if (!token || !organization) throw new Error("Set SENTRY_ORG (the organization slug) and SENTRY_AUTH_TOKEN (an auth token with project:read and event:write).");
  const sentry = createSentryTools({ organization, token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Triage",
      instructions: "List the newest unresolved issues. Resolve only an issue the user names.",
      model: "openai:gpt-4o-mini",
      tools: sentry
    },
    "List the unresolved issues, then resolve WEB-1A: it was fixed in the last release.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "sentry_update_issue" && request.arguments.status === "resolved"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "resolving is reversible" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
