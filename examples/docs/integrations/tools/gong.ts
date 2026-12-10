// Gong: an agent that finds last week's calls with a customer and reads one transcript. Every Gong tool is a read, so
// no approval handler is needed.
import { createGongTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const key = env.GONG_ACCESS_KEY, secret = env.GONG_ACCESS_KEY_SECRET;
  if (!key || !secret) throw new Error("Set GONG_ACCESS_KEY and GONG_ACCESS_KEY_SECRET to a Gong API key with read scopes.");
  const gong = createGongTools({ token: `${key}:${secret}`, maxResults: 20 }); // (1)

  const result = await runAgent(
    {
      name: "Account review",
      instructions: "Find the calls in the window the user names, then read the transcript of the most recent one and summarise it.",
      model: "openai:gpt-4o-mini",
      tools: gong
    },
    "What did we discuss on our last call between 2026-01-05 and 2026-01-12?"
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "failed"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
