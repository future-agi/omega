// Slack: an agent reads a channel and posts a one-line digest there. Posting is a write, so the
// runtime asks the approveTool handler first; reading needs no approval.
import { createSlackTools, runAgent, type ToolApprovalRequest } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const slack = createSlackTools({ token: env.SLACK_BOT_TOKEN ?? "" }); // (1)

  const approveTool = (request: ToolApprovalRequest) => {
    console.log(`approval asked: ${request.toolName} (${request.risk})`); // (2)
    return { approved: true, reviewerId: "ops-lead" };
  };

  const result = await runAgent(
    {
      name: "Ops digest",
      instructions: "Read the channel, then post a one-line digest of it to the same channel.",
      model: "openai:gpt-4o-mini",
      tools: slack
    },
    "Post a digest of today's messages in channel C0OPS.",
    { approveTool } // (3) without it, every write is refused
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : call.error}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
