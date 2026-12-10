// The MCP page's minimal example: an agent uses the tools of a local MCP server over stdio.
import { fileURLToPath } from "node:url";
import { importMcpTools, McpStdioClient, runAgent } from "@omega/core";

// A small MCP server written in plain JavaScript: add_note, list_notes and server_env.
export const NOTES_SERVER = fileURLToPath(
  new URL("../../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url)
);

export async function main() {
  const client = new McpStdioClient({ command: process.execPath, args: [NOTES_SERVER] }); // (1)
  try {
    const tools = await importMcpTools(client, { namePrefix: "notes_" }); // (2)
    console.log(`imported: ${tools.map((tool) => tool.name).join(", ")}`);

    const result = await runAgent(
      {
        name: "Note taker",
        instructions: "Save the note with notes_add_note, then confirm in one sentence.",
        model: "openai:gpt-4o-mini",
        tools
      },
      "Remember that the release is on Friday.",
      {
        approveTool: (request) => {
          console.log(`approval asked: ${request.toolName} (risk ${request.risk})`); // (3)
          return { approved: true, reviewerId: "you" };
        }
      }
    );
    console.log(`answer: ${result.content}`);
    return result;
  } finally {
    await client.close(); // (4)
  }
}

if (process.argv[1] === import.meta.filename) await main();
