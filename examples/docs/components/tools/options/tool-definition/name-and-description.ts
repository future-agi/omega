// ToolDefinition.name and .description: what the model calls a tool by and reads to choose it.
import { runAgent, tool, ToolRegistry } from "@omega/core";

export const searchNotes = tool({
  name: "notes.search", // (1)
  description: "Search the team's notes by keyword. Returns matching note titles.", // (2)
  inputSchema: { query: "string" },
  execute: ({ query }: { query: string }) => ({ query, titles: ["Q3 planning", "Q3 retro"] })
});

// A second tool under the same name, with a different body.
export const searchNotesV2 = tool({
  name: "notes.search",
  description: "Search notes (version 2).",
  inputSchema: { query: "string" },
  execute: () => ({ titles: [] })
});

export async function main() {
  const helper = {
    name: "Notes helper",
    instructions: "Use notes.search to find notes.",
    model: "openai:gpt-4o-mini"
  };
  const result = await runAgent({ ...helper, tools: [searchNotes] }, "Find my Q3 notes.");

  let duplicate = "";
  try {
    await runAgent({ ...helper, tools: [searchNotes, searchNotesV2] }, "Find my Q3 notes."); // (3)
  } catch (error) {
    duplicate = (error as Error).message;
  }
  let registryDuplicate = "";
  try {
    new ToolRegistry().register(searchNotes).register(searchNotesV2); // (4)
  } catch (error) {
    registryDuplicate = (error as Error).message;
  }
  return { result, duplicate, registryDuplicate };
}

if (process.argv[1] === import.meta.filename) await main();
