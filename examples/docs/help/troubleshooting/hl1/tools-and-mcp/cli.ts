// The CLI entry on the tools-and-mcp page: an MCP server added at project scope, which chat never
// loads, then the same server at user scope. The server is cookbook 16's, copied into the project.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { readFileSync } from "node:fs";
import { CliSession } from "../omega-cli.ts";

const NOTES_SERVER = new URL("../../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url);

export async function main() {
  const cli = new CliSession();
  try {
    cli.writeFile("notes-server.mjs", readFileSync(NOTES_SERVER, "utf8"));
    cli.run(["mcp", "add", "notes", "node", "notes-server.mjs", "--scope", "project"]);
    cli.run(["doctor"], { only: /^\s{2}mcp$|MCP config|warning|problems|all good/ });
    cli.run(["mcp", "add", "notes", "node", "notes-server.mjs"]);
    cli.run(["mcp", "test", "notes"]);
    const transcript = cli.transcript.replace(/\(\d+ms\)/g, "(<n>ms)");
    return { transcript, runs: cli.runs };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).transcript);
