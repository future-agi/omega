// The servers `omega mcp add` recorded, outside chat: loadOmegaMcpServers reads the user-scope list in
// <omega home>/config.json, and connectOmegaMcpServers starts each one and imports its tools. The test
// points OMEGA_HOME at a fresh home that holds one server.
import { connectOmegaMcpServers, loadOmegaMcpServers } from "@omega/core";

export async function main() {
  const mcp = await connectOmegaMcpServers(await loadOmegaMcpServers()); // (1)
  try {
    const lines = mcp.servers.map((server) => `${server.name}: ${server.status}, ${server.toolNames.join(", ")}`);
    for (const line of lines) console.log(line);
    return { lines, toolNames: mcp.tools.map((tool) => tool.name) }; // (2)
  } finally {
    await mcp.close(); // (3)
  }
}

if (process.argv[1] === import.meta.filename) await main();
