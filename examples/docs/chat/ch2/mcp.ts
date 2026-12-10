// The smallest example on the "MCP servers, plugins and skills" page: add the tracker MCP server with
// `omega mcp add`, probe it with `omega mcp test`, then pipe mcp.session into `omega chat` on the
// offline echo backend and read what the chat bridged. With --trusted, the server is added trusted.
// Run from the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/mcp.ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ChatSession, at, makeWorkspace, omega, type ChatRecord, type Workspace } from "./chat-driver.ts";

export const SERVER = fileURLToPath(new URL("./tracker/tracker-server.ts", import.meta.url));
export const SESSION = new URL("./mcp.session", import.meta.url);

export function sessionLines(): string[] {
  return readFileSync(SESSION, "utf8").split("\n").filter((line) => line.trim().length > 0);
}

/** `omega mcp add tracker node tracker-server.ts --env TRACKER_FILE=<project>/tracker.json [--trusted]`. */
export function addTracker(ws: Workspace, options: { trusted?: boolean } = {}) {
  const trackerFile = join(ws.project, "tracker.json");
  const args = ["mcp", "add", "tracker", "node", SERVER, "--env", `TRACKER_FILE=${trackerFile}`];
  return omega(ws, options.trusted === true ? [...args, "--trusted"] : args);
}

export interface ToolRow {
  readonly name: string;
  readonly risk: string;
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly source: string;
}

export async function main(options: { trusted?: boolean } = {}) {
  const ws = makeWorkspace();
  try {
    const add = addTracker(ws, options);
    const probe = omega(ws, ["mcp", "test", "tracker", "--json"]);
    const chat = ChatSession.start(ws);
    const receipts: { line: string; record: ChatRecord }[] = [];
    try {
      for (const line of sessionLines()) receipts.push({ line, record: await chat.command(line) });
    } finally {
      await chat.close();
    }
    return { add, probe: JSON.parse(probe.stdout) as Record<string, unknown>, receipts, notices: chat.notices };
  } finally {
    ws.cleanup();
  }
}

/** The lines the page prints: each command, then what it reported. */
export function describe(run: Awaited<ReturnType<typeof main>>, options: { trusted?: boolean } = {}): string[] {
  const flag = options.trusted === true ? " --trusted" : "";
  const out = [
    `$ omega mcp add tracker node tracker-server.ts --env TRACKER_FILE=tracker.json${flag}`,
    run.add.stdout.trim(),
    "$ omega mcp test tracker",
    `connected ${run.probe["connected"]}, ${run.probe["toolCount"]} tools: ${(run.probe["toolNames"] as string[]).join(", ")}`
  ];
  for (const { line, record } of run.receipts) {
    if (line === "/mcp") {
      const [server] = at(record, "mcp.servers") as { name: string; transport: string; trusted: boolean; tools: string[] }[];
      out.push(`/mcp    ${server!.name} over ${server!.transport}, trusted ${server!.trusted}, ${server!.tools.length} tools bridged`);
    }
    if (line === "/tools") {
      const rows = (record["tools"] as ToolRow[]).filter((tool) => tool.source === "mcp");
      rows.forEach((tool, index) => {
        const lead = index === 0 ? "/tools  " : "        ";
        out.push(`${lead}${tool.name.padEnd(26)}risk ${tool.risk.padEnd(5)} read-only ${tool.readOnly}`);
      });
    }
  }
  return out;
}

if (process.argv[1] === import.meta.filename) {
  const trusted = process.argv.includes("--trusted");
  for (const line of describe(await main({ trusted }), { trusted })) console.log(line);
}
