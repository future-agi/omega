// A Sandbox is an interface: any object with `mode`, `run`, `readFile`, `writeFile` and `listFiles`
// can be the sandbox of a run. This one wraps a LocalSandbox and refuses every write.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox, runAgent, tool, type Sandbox } from "@omega/core";

const readNote = tool({
  name: "read_note",
  description: "Read notes.md.",
  inputSchema: {},
  execute: async (_input, context) => ({ text: await context.sandbox.readFile("notes.md") })
});
const saveNote = tool({
  name: "save_note",
  description: "Replace notes.md.",
  inputSchema: { text: "string" },
  execute: async ({ text }: { text: string }, context) => {
    await context.sandbox.writeFile("notes.md", text);
    return { saved: true };
  }
});

function readOnly(inner: Sandbox): Sandbox {
  const refuse = async (): Promise<never> => {
    throw new Error("This workspace is read-only.");
  };
  return {
    mode: inner.mode, // (1)
    run: refuse, // (2)
    readFile: (path) => inner.readFile(path),
    listFiles: (path) => inner.listFiles(path),
    writeFile: refuse
  };
}

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-readonly-"));
  await writeFile(join(root, "notes.md"), "buy milk\n");
  try {
    const result = await runAgent(
      {
        name: "Notes",
        instructions: "Read the notes, then add eggs to them.",
        model: "openai:gpt-4o-mini",
        tools: [readNote, saveNote]
      },
      "Add eggs to my notes.",
      { sandboxFactory: () => readOnly(new LocalSandbox({ mode: "local", root })) } // (3)
    );
    for (const call of result.toolResults) {
      console.log(`${call.name} ${call.ok ? JSON.stringify(call.content) : `failed: ${call.error}`}`);
    }
    return result;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
