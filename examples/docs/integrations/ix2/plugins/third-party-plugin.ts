// A plugin that adds a third-party MCP server: the official filesystem server, started with npx and
// limited to one folder. The plugin is a manifest and nothing else. Install it with the CLI, then
// resolve and call it from code; only the two tools the manifest names are imported.
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  McpStdioClient,
  importMcpTools,
  parseOmegaPluginManifest,
  parseOmegaPluginRegistry,
  resolveOmegaPluginMcpServers
} from "@omega/core";
import { omegaCli } from "./cli.ts";

export const FILES_PLUGIN = fileURLToPath(new URL("./files-plugin", import.meta.url));

export async function main(dir: string) {
  await cp(FILES_PLUGIN, join(dir, "files-plugin"), { recursive: true });
  const docs = join(dir, "docs");
  await mkdir(docs);
  await writeFile(join(docs, "release.md"), "Ship on Friday.\n");
  const home = join(dir, "home");
  const omega = omegaCli(dir, home);
  const config = { FILES_ROOT: docs }; // (1)

  const added = await omega(["plugins", "add", "./files-plugin", "--yes", "--json"]); // (2)
  console.log(`add: exit ${added.exit}, ${added.json.id}@${added.json.version}, ${added.json.availability.status}`);
  const inspected = await omega(["plugins", "inspect", "acme.files", "--json"], config);
  const [planned] = inspected.json.resolvedServers;
  console.log(`inspect: would start ${planned.name} over ${planned.transport}`);

  const registry = parseOmegaPluginRegistry(JSON.parse(await readFile(join(home, "plugins.json"), "utf8")), (value) => {
    const parsed = parseOmegaPluginManifest(value);
    return parsed.ok ? parsed.manifest : undefined;
  });
  const { servers } = resolveOmegaPluginMcpServers(registry.plugins, {
    env: config,
    omegaVersion: "0.0.1",
    joinPath: (root, relative) => join(root, relative)
  });
  const server = servers[0]!;
  console.log(`resolved: ${server.command} ${server.args!.slice(0, 2).join(" ")} <FILES_ROOT>`); // (3)
  const client = new McpStdioClient({ command: server.command!, args: server.args ?? [], env: server.env ?? {}, requestTimeoutMs: 60_000 });
  try {
    const allowed = new Set(server.enabledTools ?? []); // (4)
    const all = await importMcpTools(client, { namePrefix: "files_" });
    const tools = all.filter((tool) => allowed.has(tool.name.slice("files_".length)));
    console.log(`server offers ${all.length} tools; imported: ${tools.map((tool) => tool.name).join(", ")}`);
    const listed = await client.callTool("list_directory", { path: docs });
    const read = await client.callTool("read_text_file", { path: join(docs, "release.md") });
    console.log(`list_directory -> ${text(listed.content)}`);
    console.log(`read_text_file -> ${text(read.content).trim()}`);
    return { added, inspected, server, tools };
  } finally {
    await client.close();
  }
}

function text(content: unknown): string {
  return (content as Array<{ text: string }>)[0]!.text;
}
