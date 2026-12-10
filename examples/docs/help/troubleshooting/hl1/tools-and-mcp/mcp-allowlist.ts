import { connectAndRegisterMcpServer, ToolRegistry, type McpCatalogServer } from "@omega/core";

export async function main(serverFile: string) {
  const notes: McpCatalogServer = {
    id: "notes",
    name: "Team notes",
    description: "Save and list short notes.",
    transport: "stdio",
    command: process.execPath,
    args: [serverFile]
  };
  const registry = new ToolRegistry();
  const mounted = await connectAndRegisterMcpServer("notes", registry, {
    allowlist: [notes] // (1) untrusted: each call still needs approval
  });
  await mounted.client.close?.();
  return mounted.toolNames;
}
