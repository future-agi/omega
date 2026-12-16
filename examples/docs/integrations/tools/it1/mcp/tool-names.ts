// MCP tool names: the gateway names a tool `<server>__<tool>`, a local `omega mcp add` import names it
// `<server>_<tool>`. A local spec run with `omega run --spec` takes the one-underscore name; the
// gateway form is blocked by the agent contract, with a line naming the local form.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { CliSession, REPO } from "../../../../help/troubleshooting/hl1/omega-cli.ts";

const SERVER = `${REPO}examples/cookbook/16-mcp-notes-agent/notes-server.mjs`;

/** The tool names the page compares: the gateway form and the local form of the notes server's list_notes. */
export const NAMES = { gateway: "notes__list_notes", local: "notes_list_notes" } as const;

function spec(tool: string): string {
  return `${JSON.stringify({ id: "notes", name: "Notes", instructions: "List the notes.", model: "echo", tools: [tool] }, null, 2)}\n`;
}

export async function main() {
  const cli = new CliSession();
  try {
    cli.run(["mcp", "add", "notes", "--trusted", "--", process.execPath, SERVER], { hidden: true });
    cli.writeFile("agent.json", spec(NAMES.gateway));
    cli.run(["run", "--spec", "agent.json", "--input", "What notes are there?"]); // (1)
    cli.writeFile("agent.json", spec(NAMES.local));
    cli.run(["run", "--spec", "agent.json", "--input", "What notes are there?"]); // (2)
    return { transcript: cli.normalize(cli.transcript), runs: cli.runs };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).transcript);
