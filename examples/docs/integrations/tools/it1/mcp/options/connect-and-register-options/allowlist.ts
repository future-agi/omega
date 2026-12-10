// ConnectAndRegisterOptions: `allowlist` admits a server the curated catalog does not hold;
// `cwd`, `env` and `requestTimeoutMs` go to the stdio client the call builds. Any other id is
// refused before a process starts.
import { fileURLToPath } from "node:url";
import { connectAndRegisterMcpServer, ToolRegistry, type McpCatalogServer } from "@omega/core";

const NOTES_SERVER = fileURLToPath(
  new URL("../../../../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url)
);

const notesServer: McpCatalogServer = {
  id: "notes", // (1)
  name: "Team notes",
  description: "Save and list short notes.",
  transport: "stdio",
  command: process.execPath,
  args: [NOTES_SERVER]
};

export async function main(dir: string) {
  const registry = new ToolRegistry();
  const mounted = await connectAndRegisterMcpServer("notes", registry, {
    allowlist: [notesServer], // (2)
    cwd: dir, // (3)
    env: { NOTES_FILE: "notes.json" },
    requestTimeoutMs: 10_000
  });
  console.log(`registered: ${mounted.toolNames.join(", ")}`); // (4) untrusted: calls need approval

  const refused = await connectAndRegisterMcpServer("scratchpad", registry).catch(
    (error: Error) => `${error.name}: ${error.message.split(". Allowed")[0]}` // (5)
  );
  console.log(refused);
  await mounted.client.close?.();
  return { mounted, registry };
}

if (process.argv[1] === import.meta.filename) await main(process.cwd());
