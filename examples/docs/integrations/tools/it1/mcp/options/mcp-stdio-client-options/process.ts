// McpStdioClientOptions: `command`, `args`, `cwd` and `env` decide which process starts, where,
// and which environment variables it can read.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpStdioClient } from "@omega/core";

const NOTES_SERVER = fileURLToPath(
  new URL("../../../../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url)
);

export async function main(dir: string) {
  const client = new McpStdioClient({
    command: process.execPath, // (1)
    args: [NOTES_SERVER],
    cwd: dir, // (2)
    env: { NOTES_FILE: "notes.json" } // (3)
  });
  try {
    await client.callTool("add_note", { text: "Written in the server's cwd." });
    const env = await client.callTool("server_env", {}); // (4)
    const text = (env.content?.[0] as { text: string }).text;
    return {
      envNames: text.split(","),
      file: JSON.parse(await readFile(join(dir, "notes.json"), "utf8")) as string[]
    };
  } finally {
    await client.close();
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.cwd()));
