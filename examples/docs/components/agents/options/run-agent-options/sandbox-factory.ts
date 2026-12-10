// RunAgentOptions: `sandboxFactory` and `disposeSandboxAfterRun`. The factory builds the sandbox
// for each run, here a fresh local directory per session, and the runtime disposes of it when the
// run ends.
import { join } from "node:path";
import { LocalSandbox, runAgent, tool } from "@omega/core";

export async function main(workspaces: string) {
  const saveNote = tool({
    name: "save_note",
    description: "Save a note to notes.txt.",
    inputSchema: { text: "string" },
    execute: async ({ text }: { text: string }, context) => {
      await context.sandbox.writeFile("notes.txt", text);
      return { saved: true };
    }
  });
  const notes = {
    name: "Notes",
    instructions: "Save the note.",
    model: "openai:gpt-4o-mini",
    tools: [saveNote]
  };
  const disposed: string[] = [];

  const result = await runAgent(
    notes,
    { input: "Remember: call the courier at 3pm.", sessionId: "chat-7" },
    {
      sandboxFactory: (_agent, input) => {
        const sandbox = new LocalSandbox(join(workspaces, input.sessionId ?? "default")); // (1)
        const dispose = async () => void disposed.push(input.sessionId ?? "");
        return Object.assign(sandbox, { dispose });
      },
      disposeSandboxAfterRun: true // (2)
    }
  );
  return { result, disposed };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? ".omega/workspaces");
