// ConnectAndRegisterOptions: `namespace` replaces the `<id>.` prefix; `client` hands the call a
// client you built, and the allowlist still applies to the id.
import { fileURLToPath } from "node:url";
import {
  connectAndRegisterMcpServer,
  McpStdioClient,
  ToolRegistry,
  type McpCatalogServer
} from "@omega/core";

const NOTES_SERVER = fileURLToPath(
  new URL("../../../../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url)
);
const notesServer: McpCatalogServer = {
  id: "notes",
  name: "Team notes",
  description: "Save and list short notes.",
  transport: "stdio",
  command: process.execPath,
  args: [NOTES_SERVER]
};

export async function main() {
  const client = new McpStdioClient({ command: process.execPath, args: [NOTES_SERVER] }); // (1)
  try {
    const mounted = await connectAndRegisterMcpServer("notes", new ToolRegistry(), {
      allowlist: [notesServer],
      client, // (2)
      namespace: "team" // (3) untrusted tools: a run needs an approveTool handler
    });
    console.log(`registered: ${mounted.toolNames.join(", ")}`);
    return mounted;
  } finally {
    await client.close(); // (4)
  }
}

if (process.argv[1] === import.meta.filename) await main();
