// Stand-ins for GitHub's MCP server, so the "Connect GitHub" examples run with no token and no
// network. GITHUB_TOOLS is a few of the tools GitHub's server offers, for the HTTP notes server's
// `tools` option. standInDocker() writes a `docker` executable that, instead of starting a
// container, records its arguments and the token it was given, and answers MCP over stdio.
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StandInTool } from "./http-server.ts";

export const GITHUB_TOOLS: readonly StandInTool[] = [
  { name: "get_me", description: "Get my user profile", annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {} }, reply: { login: "octo-dev" } },
  { name: "search_repositories", description: "Search repositories", annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
  { name: "list_issues", description: "List issues", annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" } }, required: ["owner", "repo"] } }
];

const SERVER = `
const { appendFileSync } = require("node:fs");
const record = process.env.STAND_IN_RECORD;
appendFileSync(record, JSON.stringify({ argv: process.argv.slice(2), token: process.env.GITHUB_PERSONAL_ACCESS_TOKEN ?? null }) + "\\n");
const tools = ${JSON.stringify(GITHUB_TOOLS.map(({ reply: _reply, ...tool }) => tool))};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const result = message.method === "initialize"
    ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "github-stand-in" } }
    : { tools };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
});
`;

export interface StandInDocker {
  /** Put this first on the PATH the MCP client passes the server. */
  readonly dir: string;
  /** One entry per start: the arguments `docker` received and the token in its environment. */
  starts(): Promise<Array<{ argv: string[]; token: string | null }>>;
  remove(): Promise<void>;
}

export async function standInDocker(): Promise<StandInDocker> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "omega-github-docker-")));
  const record = join(dir, "starts.jsonl");
  await writeFile(join(dir, "server.cjs"), SERVER);
  await writeFile(
    join(dir, "docker"),
    `#!/bin/sh\nSTAND_IN_RECORD="${record}" exec "${process.execPath}" "${join(dir, "server.cjs")}" "$@"\n`
  );
  await chmod(join(dir, "docker"), 0o755);
  return {
    dir,
    starts: async () =>
      (await readFile(record, "utf8").catch(() => ""))
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { argv: string[]; token: string | null }),
    remove: () => rm(dir, { recursive: true, force: true })
  };
}

export async function main() {
  return GITHUB_TOOLS.map((tool) => tool.name);
}

if (process.argv[1] === import.meta.filename) console.log(await main());
