// Use an installed plugin's tools from your own code: read the registry `omega plugins add` wrote,
// resolve the servers that may start, and connect to each with the MCP client.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  McpStdioClient,
  importMcpTools,
  parseOmegaPluginManifest,
  parseOmegaPluginRegistry,
  resolveOmegaPluginMcpServers
} from "@omega/core";

export async function main(omegaHome: string, env: Record<string, string | undefined>) {
  const raw = JSON.parse(await readFile(join(omegaHome, "plugins.json"), "utf8")); // (1)
  const registry = parseOmegaPluginRegistry(raw, (value) => {
    const parsed = parseOmegaPluginManifest(value);
    return parsed.ok ? parsed.manifest : undefined;
  });
  const { servers, skipped } = resolveOmegaPluginMcpServers(registry.plugins, {
    env, // (2)
    omegaVersion: "0.0.1", // (3)
    joinPath: (root, relative) => join(root, relative)
  });
  for (const skip of skipped) console.log(`not started: ${skip.note}`);

  for (const server of servers) {
    const client = new McpStdioClient({
      command: server.command!,
      args: server.args ?? [],
      env: server.env ?? {} // (4)
    });
    try {
      const allowed = new Set(server.enabledTools ?? []); // (5)
      const tools = (await importMcpTools(client, { namePrefix: `${server.name}_` })).filter(
        (tool) => allowed.size === 0 || allowed.has(tool.name.slice(server.name.length + 1))
      );
      console.log(`${server.name}: ${tools.map((tool) => tool.name).join(", ")}`);
      await client.callTool("add_note", { text: "Plugins run out of process." });
      const listed = await client.callTool("list_notes", {});
      console.log(`list_notes: ${JSON.stringify(listed.structuredContent)}`);
    } finally {
      await client.close();
    }
  }
  return { servers, skipped };
}
