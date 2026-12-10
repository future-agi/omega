// The runtime runs one agent and gives each tool call a context: who the run is for, which
// session and workspace it belongs to, the caller's metadata, the sandbox and the cancel signal.
import { runAgent, tool } from "@omega/core";

const whoAmI = tool({
  name: "who_am_i",
  description: "Return the caller's identity and plan.",
  inputSchema: {},
  execute: (_input, context) => ({
    userId: context.userId ?? null, // (1)
    sessionId: context.sessionId,
    plan: context.metadata?.plan ?? "free" // (2)
  })
});

export async function main() {
  const result = await runAgent(
    {
      name: "Account helper",
      instructions: "Call who_am_i, then answer.",
      model: "openai:gpt-4o-mini",
      tools: [whoAmI]
    },
    "Which plan am I on?",
    { run: { userId: "user-7", sessionId: "support-42", metadata: { plan: "pro" } } } // (3)
  );
  console.log(`tool saw: ${JSON.stringify(result.toolResults[0]?.content)}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
