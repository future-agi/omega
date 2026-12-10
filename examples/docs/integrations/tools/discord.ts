// Discord: an agent that reads a channel's latest messages and posts a one-line summary. Reads run
// freely; the post waits for approveTool, which here approves a send_message to one channel that pings
// no one and refuses everything else.
import { createDiscordTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.DISCORD_BOT_TOKEN;
  const channelId = env.DISCORD_CHANNEL_ID;
  if (!token || !channelId) throw new Error("Set DISCORD_BOT_TOKEN to a bot token and DISCORD_CHANNEL_ID to the channel's id.");
  const discord = createDiscordTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Digest",
      instructions: "Read the channel's latest messages, then post a one-line summary of them to the same channel.",
      model: "openai:gpt-4o-mini",
      tools: discord
    },
    `Summarise the latest messages of channel ${channelId} in one line and post it there.`,
    {
      approveTool: (request) => {
        const approved = request.toolName === "discord_send_message" && request.arguments.channelId === channelId && request.arguments.allowedMentions === undefined; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a post to the digest channel" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
