// The declarative form: the agent's own `sandbox` policy. Without one the agent gets mode "none",
// on which every file and command operation throws; with one, the runtime builds the sandbox for
// each run with createSandbox(policy).
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent, tool } from "@omega/core";

const saveNote = tool({
  name: "save_note",
  description: "Save a note to a file in the workspace.",
  inputSchema: { path: "string", text: "string" },
  execute: async ({ path, text }: { path: string; text: string }, context) => {
    await context.sandbox.writeFile(path, text); // (3) the agent's sandbox policy applies here
    return { saved: path };
  }
});

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-spec-sandbox-"));
  const noteTaker = {
    name: "Note taker",
    instructions: "Save the note the user gives you.",
    model: "openai:gpt-4o-mini",
    tools: [saveNote]
  };
  try {
    const task = "Save 'buy milk' to notes/shopping.txt.";
    const withoutSandbox = await runAgent(noteTaker, task); // (1)
    const withSandbox = await runAgent(
      { ...noteTaker, sandbox: { mode: "local", root, inheritEnv: false } }, // (2)
      task
    );
    for (const [label, run] of [["no sandbox", withoutSandbox], ["local", withSandbox]] as const) {
      const call = run.toolResults[0]!;
      console.log(`${label}: ${call.ok ? "saved" : `failed: ${call.error}`}`);
    }
    console.log(`file: ${await readFile(join(root, "notes/shopping.txt"), "utf8")}`);
    return { withoutSandbox, withSandbox };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
