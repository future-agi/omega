// An issue tracker as an MCP server, for the terminal agent's "MCP servers, plugins and skills" page.
// Dependency-free: newline-delimited JSON-RPC 2.0 over stdio, which is the MCP stdio transport. Node
// runs it as it is (`node tracker-server.ts`): its types are annotations Node strips.
// Issues live in the JSON file named by TRACKER_FILE; with no file, the server starts from SEED.
// The annotations below are the server's own claims about each tool. Omega believes them only for a
// server you add with --trusted.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Readable } from "node:stream";

interface Issue {
  id: string;
  title: string;
  label: string;
  state: "open" | "closed";
  comments: string[];
}

type Args = Record<string, unknown>;
type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const FILE = process.env["TRACKER_FILE"];

export const SEED: Issue[] = [
  { id: "ISS-101", title: "Login times out on slow networks", label: "blocker", state: "open", comments: [] },
  { id: "ISS-102", title: "Typo on the settings page", label: "minor", state: "open", comments: [] },
  { id: "ISS-103", title: "CSV export drops the last row", label: "blocker", state: "open", comments: ["Fix in PR #88"] }
];

const load = (): Issue[] => (FILE && existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : structuredClone(SEED));
const save = (issues: Issue[]) => FILE && writeFileSync(FILE, `${JSON.stringify(issues, null, 2)}\n`);

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false
});

export const TOOLS = [
  {
    name: "list_issues",
    description: "List open issues, optionally only those with one label.",
    inputSchema: object({ label: { type: "string" } }),
    annotations: { readOnlyHint: true }
  },
  {
    name: "get_issue",
    description: "Read one issue with its comments.",
    inputSchema: object({ id: { type: "string" } }, ["id"]),
    annotations: { readOnlyHint: true }
  },
  {
    name: "comment_on_issue",
    description: "Add a comment to an issue.",
    inputSchema: object({ id: { type: "string" }, text: { type: "string" } }, ["id", "text"]),
    annotations: { readOnlyHint: false }
  },
  {
    name: "close_issue",
    description: "Close an issue.",
    inputSchema: object({ id: { type: "string" } }, ["id"]),
    annotations: { destructiveHint: true }
  }
];

const text = (value: string, isError = false): ToolResult => ({
  content: [{ type: "text", text: value }],
  ...(isError ? { isError: true } : {})
});

export function callTool(name: string, args: Args): ToolResult | undefined {
  const issues = load();
  const issue = issues.find((candidate) => candidate.id === args["id"]);
  switch (name) {
    case "list_issues": {
      const open = issues.filter((item) => item.state === "open" && (!args["label"] || item.label === args["label"]));
      return text(JSON.stringify(open.map(({ id, title, label, comments }) => ({ id, title, label, comments: comments.length }))));
    }
    case "get_issue":
      return issue ? text(JSON.stringify(issue)) : text(`no issue ${String(args["id"])}`, true);
    case "comment_on_issue":
      if (!issue) return text(`no issue ${String(args["id"])}`, true);
      issue.comments.push(String(args["text"]));
      save(issues);
      return text(`commented on ${issue.id}`);
    case "close_issue":
      if (!issue) return text(`no issue ${String(args["id"])}`, true);
      issue.state = "closed";
      save(issues);
      return text(`closed ${issue.id}`);
    default:
      return undefined;
  }
}

interface Message {
  id?: number | string;
  method?: string;
  params?: { protocolVersion?: string; name?: string; arguments?: Args };
}

const send = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);

// Only "\n" ends a message. node:readline would also cut one at U+2028 and U+2029, which JSON allows in a string.
function onMessage(input: Readable, answer: (line: string) => void): void {
  let rest = "";
  input.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    for (const line of lines) answer(line);
  }).on("end", () => answer(rest));
}

/** Answer JSON-RPC requests on stdin until stdin closes. */
export function serve(): void {
  onMessage(process.stdin, (line) => {
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      return;
    }
    if (message.id === undefined) return; // a notification, such as notifications/initialized
    const reply = (result: object) => send({ jsonrpc: "2.0", id: message.id, result });
    const fail = (code: number, reason: string) => send({ jsonrpc: "2.0", id: message.id, error: { code, message: reason } });
    const params = message.params ?? {};
    switch (message.method) {
      case "initialize":
        return reply({
          protocolVersion: params.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "docs-tracker", version: "1.0.0" }
        });
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: TOOLS });
      case "tools/call": {
        const result = callTool(params.name ?? "", params.arguments ?? {});
        return result === undefined ? fail(-32602, `unknown tool ${params.name}`) : reply(result);
      }
      default:
        return fail(-32601, `method not found: ${message.method}`);
    }
  });
}

/** For the docs runner: the tools a client lists, and one call, without a process. */
export async function main() {
  return { tools: TOOLS.map((tool) => tool.name), blockers: callTool("list_issues", { label: "blocker" }) };
}

if (process.argv[1] === import.meta.filename) serve();
