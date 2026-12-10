// Fix for "Sandbox execution is disabled for this agent": an agent with no sandbox policy runs its
// tools against a sandbox that refuses everything. Give the agent a sandbox.
import { runAgent, tool } from "@omega/core";

export async function main(root: string) {
  const saveNote = tool({
    name: "save_note",
    description: "Save a note to a file in the workspace.",
    inputSchema: { path: "string", text: "string" },
    execute: async ({ path, text }: { path: string; text: string }, context) => {
      await context.sandbox.writeFile(path, text);
      return { saved: path };
    }
  });
  const result = await runAgent(
    {
      name: "Note taker",
      instructions: "Save the note the user gives you.",
      model: "openai:gpt-4o-mini",
      tools: [saveNote],
      sandbox: { mode: "local", root, inheritEnv: false } // (1)
    },
    "Save 'buy milk' to notes/shopping.txt."
  );
  return result.toolResults.map((call) =>
    call.ok ? `${call.name} ok` : `${call.name}: ${call.error}`
  );
}
