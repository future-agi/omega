// ToolDefinition.execute(input, context): the validated arguments, and who and what the call is for.
import { runAgent, tool } from "@omega/core";

export const lookupAccount = tool({
  name: "lookup_account",
  description: "Look up the signed-in customer's account.",
  inputSchema: { field: { type: "string", enum: ["plan", "balance"] } },
  annotations: { readOnly: true },
  execute: async ({ field }: { field: string }, context) => {
    context.signal?.throwIfAborted(); // (1)
    return {
      field,
      userId: context.userId ?? null, // (2)
      workspaceId: context.workspaceId ?? null,
      sessionId: context.sessionId,
      agentId: context.agent.id,
      channel: context.metadata?.channel ?? null, // (3)
      value: field === "plan" ? "team" : 120
    };
  }
});

export async function main(signal = new AbortController().signal) {
  return runAgent(
    {
      name: "Account helper",
      instructions: "Answer from lookup_account.",
      model: "openai:gpt-4o-mini",
      tools: [lookupAccount]
    },
    "What plan am I on?",
    {
      run: {
        userId: "user-42",
        workspaceId: "acme",
        sessionId: "session-7",
        metadata: { channel: "web" },
        signal
      }
    } // (4)
  );
}

if (process.argv[1] === import.meta.filename) await main();
