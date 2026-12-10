// Give an agent a sandbox: sandboxFactory builds one per run, and every tool reads it from its
// context. The tool below writes only through context.sandbox, so the sandbox's root applies to it.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox, runAgent, tool } from "@omega/core";

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-notes-"));
  const saveNote = tool({
    name: "save_note",
    description: "Save a note to a file in the workspace.",
    inputSchema: { path: "string", text: "string" },
    execute: async ({ path, text }: { path: string; text: string }, context) => {
      await context.sandbox.writeFile(path, text); // (1)
      return { saved: path };
    }
  });

  try {
    const result = await runAgent(
      {
        name: "Note taker",
        instructions: "Save the note where the user asks. If that fails, save it under notes/.",
        model: "openai:gpt-4o-mini",
        tools: [saveNote]
      },
      "Save 'buy milk' to ../shopping.txt.",
      { sandboxFactory: () => new LocalSandbox({ mode: "local", root, inheritEnv: false }) } // (2)
    );
    for (const call of result.toolResults) {
      console.log(`${call.name} ${call.ok ? "ok" : `failed: ${call.error}`}`);
    }
    console.log(`notes/shopping.txt: ${await readFile(join(root, "notes/shopping.txt"), "utf8")}`);
    return result;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
