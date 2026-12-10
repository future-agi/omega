// How-to "Connect an MCP server": mount a local MCP server that is on your allowlist, give the agent
// only the server tools it needs, and approve each call. Each `### Step` on the page includes one
// range of this file, in order. Paths are relative to the repository root, where the check runs.
import {
  ToolRegistry,
  connectAndRegisterMcpServer,
  runAgent,
  type McpCatalogServer
} from "@omega/core";

// Step 1: describe the server you vouch for.
export const NOTES_SERVER: McpCatalogServer = {
  id: "notes",
  name: "Notes",
  description: "Saves and lists short notes.",
  transport: "stdio",
  command: "node",
  args: ["examples/cookbook/16-mcp-notes-agent/notes-server.mjs"], // (1)
  trusted: false // (2)
};

// Step 2: mount it. Only a server in the catalog or on your allowlist may start.
export function mountNotes(notesFile: string) {
  return connectAndRegisterMcpServer("notes", new ToolRegistry(), {
    allowlist: [NOTES_SERVER], // (1)
    namespace: "notes_", // (2)
    env: { NOTES_FILE: notesFile } // (3)
  });
}

// Step 3: give the agent the tools it needs, approve each call, and close the server.
const ALLOWED_TOOLS = ["notes_add_note", "notes_list_notes"];

export async function main(notesFile = ".omega/notes.json") {
  const notes = await mountNotes(notesFile);
  console.log(`mounted ${notes.server.id}: ${notes.toolNames.join(", ")}`);
  try {
    const result = await runAgent(
      {
        name: "Note taker",
        instructions: "Save notes with notes_add_note and read them with notes_list_notes.",
        model: "openai:gpt-4o-mini",
        tools: notes.tools.filter((tool) => ALLOWED_TOOLS.includes(tool.name)) // (1)
      },
      "Remember that the release is on Friday, then list my notes.",
      {
        approveTool: (request) => {
          console.log(`approval asked: ${request.toolName} (risk ${request.risk})`); // (2)
          return { approved: true, reviewerId: "you" };
        }
      }
    );
    console.log(`answer: ${result.content}`);
    return result;
  } finally {
    await notes.client.close?.(); // (3)
  }
}

if (process.argv[1] === import.meta.filename) await main();
