// ImportMcpToolsOptions: `namePrefix`, `source` and `trustedServer` decide each imported tool's
// name, its recorded provenance, and whether the server's own hints set its risk.
import { fileURLToPath } from "node:url";
import { importMcpTools, McpStdioClient } from "@omega/core";

const NOTES_SERVER = fileURLToPath(
  new URL("../../../../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url)
);

export async function main() {
  const client = new McpStdioClient({ command: process.execPath, args: [NOTES_SERVER] });
  try {
    const untrusted = await importMcpTools(client); // (1)
    const trusted = await importMcpTools(client, {
      namePrefix: "notes_", // (2)
      source: "notes-server", // (3)
      trustedServer: true // (4)
    });
    for (const tool of [...untrusted, ...trusted]) {
      const { risk, approval, provenance } = tool.annotations ?? {};
      console.log(`${tool.name.padEnd(17)} ${risk} ${approval?.mode} (${provenance?.source})`);
    }
    return { untrusted, trusted };
  } finally {
    await client.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
