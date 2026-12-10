// ToolExecutionContext.remember and learn: a tool writes to the app's memory and learning stores.
import { InMemoryMemoryStore, runAgent, tool } from "@omega/core";

export const savePreference = tool({
  name: "save_preference",
  description: "Remember a preference the user states, for later conversations.",
  inputSchema: { preference: "string" },
  execute: async ({ preference }: { preference: string }, context) => {
    const record = await context.remember({ // (1)
      scope: "user",
      ...(context.userId !== undefined ? { ownerId: context.userId } : {}), // (2)
      content: preference,
      tags: ["preference"],
      importance: 0.8
    });
    const item = await context.learn({ // (3)
      kind: "preference",
      content: `The user prefers: ${preference}`,
      confidence: 0.9
    });
    return { memoryId: record.id, learned: item?.status ?? "nothing" };
  }
});

export async function main(learning?: "off") {
  const memory = new InMemoryMemoryStore();
  const result = await runAgent(
    {
      name: "Assistant",
      instructions: "Save the preferences the user states.",
      model: "openai:gpt-4o-mini",
      tools: [savePreference],
      ...(learning !== undefined ? { learning } : {}) // (4)
    },
    "Please send my invoices by email.",
    { memory, run: { userId: "user-42", sessionId: "chat-7" } } // (5)
  );
  return { result, stored: await memory.list() };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
