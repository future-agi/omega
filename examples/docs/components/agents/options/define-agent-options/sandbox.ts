// DefineAgentOptions: `sandbox`. A tool reaches files and commands through `context.sandbox`.
// With no sandbox option every such operation throws; `{ mode: "local", root }` runs it under that
// root.
import { runAgent, tool } from "@omega/core";

export async function main(workspace: string) {
  const saveNote = tool({
    name: "save_note",
    description: "Save a note to notes.txt.",
    inputSchema: { text: "string" },
    execute: async ({ text }: { text: string }, context) => {
      await context.sandbox.writeFile("notes.txt", text); // (1)
      return { saved: true };
    }
  });
  const base = {
    name: "Notes",
    instructions: "Save what the user asks you to remember.",
    model: "openai:gpt-4o-mini",
    tools: [saveNote]
  };

  const noSandbox = await runAgent(base, "Remember: call the courier at 3pm."); // (2)
  const local = await runAgent(
    { ...base, sandbox: { mode: "local", root: workspace } }, // (3)
    "Remember: call the courier at 3pm."
  );
  return { noSandbox, local };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? ".omega/notes");
