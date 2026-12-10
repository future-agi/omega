// Several MCP servers in one agent: a local stdio server and a remote HTTP server mounted into one
// ToolRegistry, each under its own namespace, and one run that calls both.
import { fileURLToPath } from "node:url";
import {
  connectAndRegisterMcpServer,
  runAgent,
  ToolRegistry,
  type ConnectAndRegisterResult,
  type McpCatalogServer
} from "@omega/core";

const NOTES_SERVER = fileURLToPath(
  new URL("../../../../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url)
);

export async function main(teamUrl: string) {
  const servers: McpCatalogServer[] = [
    { id: "notes", name: "My notes", description: "Notes on this machine.", transport: "stdio",
      command: process.execPath, args: [NOTES_SERVER] },
    { id: "team", name: "Team notes", description: "Shared notes.", transport: "http",
      url: teamUrl }
  ];
  const registry = new ToolRegistry(); // (1)
  const mounts: ConnectAndRegisterResult[] = [];
  try {
    for (const server of servers) {
      const mount = await connectAndRegisterMcpServer(server, registry, {
        allowlist: servers // (2)
      });
      mounts.push(mount);
    }
    console.log(`tools: ${registry.list().map((tool) => tool.name).join(", ")}`);
    const result = await runAgent(
      {
        name: "Note taker",
        instructions: "Save each note in my notes and in the team's notes.",
        model: "openai:gpt-4o-mini",
        tools: registry.list() // (3)
      },
      "Remember that the release is on Friday.",
      { approveTool: () => ({ approved: true, reviewerId: "you" }) }
    );
    console.log(`called: ${result.toolResults.map((call) => call.name).join(", ")}`); // (4)
    console.log(`answer: ${result.content}`);
    return { mounts, registry, result };
  } finally {
    for (const mount of mounts) await mount.client.close?.(); // (5)
  }
}

// Run directly (the page's output block): starts the HTTP notes server from http-server.ts and
// answers from the recorded replies in replies.ts.
if (process.argv[1] === import.meta.filename) {
  const { startNotesHttpServer } = await import("../../http-server.ts");
  const { withReplay } = await import("@omega/core/testing");
  const { SAVE_TO_BOTH } = await import("../../replies.ts");
  const server = await startNotesHttpServer();
  try {
    await withReplay({ exchanges: SAVE_TO_BOTH }, () => main(server.url));
  } finally {
    await server.close();
  }
}
