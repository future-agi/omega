// Everything a tool's execute() receives as its second argument, the ToolExecutionContext. The
// tool below reads each field and saves a memory record through context.remember().
import { runAgent, tool } from "@omega/core";

const notePreference = tool({
  name: "note_preference",
  description: "Remember a preference of the user.",
  inputSchema: { preference: "string" },
  execute: async ({ preference }: { preference: string }, context) => {
    const record = await context.remember({ // (1)
      scope: "user",
      ownerId: context.userId ?? "anonymous",
      content: preference,
      tags: ["preference"],
      importance: 0.6
    });
    return {
      runId: context.runId.slice(0, 4), // (2)
      traceId: context.traceId.slice(0, 6),
      agent: context.agent.id,
      sessionId: context.sessionId,
      userId: context.userId ?? null,
      orgId: context.orgId ?? null,
      workspaceId: context.workspaceId ?? null,
      metadata: context.metadata ?? null,
      sandbox: context.sandbox.mode, // (3)
      signal: context.signal !== undefined, // (4)
      emitMedia: typeof context.emitMedia,
      learn: typeof context.learn,
      remembered: record.content
    };
  }
});

export async function main() {
  const result = await runAgent(
    {
      name: "Concierge",
      instructions: "Save the user's preference with note_preference.",
      model: "openai:gpt-4o-mini",
      tools: [notePreference]
    },
    "I prefer window seats.",
    {
      run: {
        sessionId: "trip-9",
        userId: "user-7",
        orgId: "acme",
        workspaceId: "travel",
        metadata: { channel: "web" },
        signal: new AbortController().signal
      }
    }
  );
  for (const [field, value] of Object.entries(result.toolResults[0]?.content ?? {})) {
    console.log(`${field.padEnd(12)} ${JSON.stringify(value)}`);
  }
  console.log(`${"written".padEnd(12)} ${result.memoriesWritten.map((m) => m.content).join(", ")}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
