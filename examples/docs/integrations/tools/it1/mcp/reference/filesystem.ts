// The official `filesystem` reference server, limited to one folder. Omega imports its tools, shows
// how much it trusts the server's hints, and calls the tools inside and outside the allowed folder.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importMcpTools, McpStdioClient } from "@omega/core";

export const FILESYSTEM = ["-y", "@modelcontextprotocol/server-filesystem@2026.8.31"];

export async function main() {
  const folder = await mkdtemp(join(tmpdir(), "omega-fs-mcp-"));
  await writeFile(join(folder, "notes.txt"), "Ship on Friday.\n");
  const client = new McpStdioClient({ command: "npx", args: [...FILESYSTEM, folder], requestTimeoutMs: 60_000 }); // (1)
  try {
    const untrusted = await importMcpTools(client, { namePrefix: "fs_" }); // (2)
    const trusted = await importMcpTools(client, { namePrefix: "fs_", source: "filesystem", trustedServer: true }); // (3)
    console.log(`imported ${untrusted.length} tools`);
    for (const name of ["fs_list_directory", "fs_read_text_file", "fs_write_file"]) {
      const risk = (tools: typeof untrusted) => tools.find((entry) => entry.name === name)?.annotations?.risk;
      console.log(`${name.padEnd(18)} untrusted: ${risk(untrusted)}, trusted: ${risk(trusted)}`);
    }

    const listed = await client.callTool("list_directory", { path: folder }); // (4)
    console.log(`list_directory -> ${text(listed.content)}`);
    await client.callTool("write_file", { path: join(folder, "todo.txt"), content: "Write the changelog.\n" });
    const read = await client.callTool("read_text_file", { path: join(folder, "todo.txt") });
    console.log(`read_text_file todo.txt -> ${text(read.content).trim()}`);

    const outside = await client.callTool("read_text_file", { path: join(tmpdir(), "elsewhere.txt") }); // (5)
    console.log(`outside the folder -> isError ${outside.isError}: ${text(outside.content).split(":")[0]}`);
    return { untrusted, trusted, listed, read, outside };
  } finally {
    await client.close();
    await rm(folder, { recursive: true, force: true });
  }
}

function text(content: unknown): string {
  return (content as Array<{ text: string }>)[0]!.text;
}

if (process.argv[1] === import.meta.filename) await main();
