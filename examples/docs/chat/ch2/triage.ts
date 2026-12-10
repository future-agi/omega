// "Triage release blockers through an MCP server", the larger example on the MCP page. The tracker
// MCP server is added trusted, with one tool kept out by per-tool selection. Then triage.session runs
// in a project whose RELEASE.md says what the release needs: a read-only researcher sub-agent reads
// the file and the tracker, and the main agent tries to comment on an issue, which needs approval.
// Run from the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/triage.ts
// With no key, a scripted model plays the LLM and everything else is the real chat and a real MCP
// server. With OMEGA_LIVE_MODEL=<vendor:model> and that vendor's key set, the session runs on it.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChatSession, at, liveEnv, makeWorkspace, omega, type ChatRecord, type Workspace } from "./chat-driver.ts";
import { SERVER } from "./mcp.ts";
import { startScriptedModel, type ScriptedRequest, type ScriptedRule } from "./scripted-model.ts";
import { liveChatArgs } from "./team.ts";

export const SESSION = new URL("./triage.session", import.meta.url);
export const USER_CONFIG = new URL("./tracker/user-config.json", import.meta.url);

export const RELEASE_MD = "# Release 2.4\n\nRelease 2.4 ships when every open issue labelled `blocker` is closed.\n";

export const ISSUES = [
  { id: "ISS-101", title: "Login times out on slow networks", label: "blocker", state: "open", comments: [] },
  { id: "ISS-102", title: "Typo on the settings page", label: "minor", state: "open", comments: [] },
  { id: "ISS-103", title: "CSV export drops the last row", label: "blocker", state: "open", comments: ["Fix in PR #88"] }
];

export function sessionLines(): string[] {
  return readFileSync(SESSION, "utf8").split("\n").filter((line) => line.trim().length > 0);
}

/**
 * The project, and the tracker added the way the page says: `omega mcp add … --trusted`, then
 * `disabledTools` added to the entry `omega mcp add` wrote in ~/.omega/config.json.
 */
export function setUp(): Workspace {
  const ws = makeWorkspace({ files: { "RELEASE.md": RELEASE_MD, "tracker.json": `${JSON.stringify(ISSUES, null, 2)}\n` } });
  const add = omega(ws, ["mcp", "add", "tracker", "node", SERVER, "--env", `TRACKER_FILE=${join(ws.project, "tracker.json")}`, "--trusted"]);
  if (add.status !== 0) throw new Error(add.stdout + add.stderr);
  const file = join(ws.home, ".omega", "config.json");
  const config = JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Record<string, unknown>[] };
  config.mcpServers[0]!["disabledTools"] = ["close_issue"];
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  return ws;
}

/** The user config the page shows, with its /path/to/ placeholders filled in for this workspace. */
export function shownConfig(ws: Workspace): unknown {
  const text = readFileSync(USER_CONFIG, "utf8")
    .replace("/path/to/tracker-server.ts", SERVER)
    .replace("/path/to/tracker.json", join(ws.project, "tracker.json"));
  return JSON.parse(text);
}

const researcher = (request: ScriptedRequest) => request.lastUser.includes("blocker issues are still open");
const call = (name: string, args: Record<string, unknown>) => ({ toolCall: { name, arguments: args } });

/** What each agent says, in order. The researcher's report is built from what its tools returned. */
export const RULES: readonly ScriptedRule[] = [
  {
    name: "researcher reads RELEASE.md",
    when: (request) => researcher(request) && request.toolResults === 0,
    reply: () => call("file_read", { path: "RELEASE.md" })
  },
  {
    name: "researcher lists blockers",
    when: (request) => researcher(request) && request.toolResults === 1,
    reply: () => call("tracker_list_issues", { label: "blocker" })
  },
  {
    name: "researcher reads ISS-103",
    when: (request) => researcher(request) && request.toolResults === 2,
    reply: () => call("tracker_get_issue", { id: "ISS-103" })
  },
  {
    name: "researcher reports",
    when: researcher,
    reply: (request) => {
      const [release = "", blockers = "", iss103 = ""] = request.toolResultTexts;
      const found = release.includes("blocker") && blockers.includes("ISS-101") && iss103.includes("PR #88");
      return {
        text: found
          ? "Two blockers are open: ISS-101 has no fix yet, and ISS-103 has a fix in PR #88. RELEASE.md says 2.4 ships when both are closed."
          : "I could not read the tracker."
      };
    }
  },
  {
    name: "main agent comments on ISS-101",
    when: (request) => request.lastUser.includes("Comment on ISS-101") && request.toolResults === 0,
    reply: () => call("tracker_comment_on_issue", { id: "ISS-101", text: "Blocks release 2.4." })
  },
  {
    name: "main agent reports",
    when: (request) => request.lastUser.includes("Comment on ISS-101"),
    reply: (request) => ({
      text: request.toolResultTexts.join(" ").includes("commented on ISS-101")
        ? "Commented on ISS-101."
        : "The comment needs your approval and was not approved, so ISS-101 is unchanged."
    })
  }
];

export interface TriageRun {
  readonly transcript: { line: string; records: ChatRecord[] }[];
  readonly offered: { readonly rule: string; readonly tools: readonly string[] }[];
  readonly issues: typeof ISSUES;
  readonly configMatchesPage: boolean;
}

export async function main(options: { live?: string } = {}): Promise<TriageRun> {
  const ws = setUp();
  try {
    const configMatchesPage =
      JSON.stringify(JSON.parse(readFileSync(join(ws.home, ".omega", "config.json"), "utf8"))) ===
      JSON.stringify(shownConfig(ws));
    const readIssues = () => JSON.parse(readFileSync(join(ws.project, "tracker.json"), "utf8")) as typeof ISSUES;
    if (options.live !== undefined) {
      const chat = ChatSession.start(ws, liveChatArgs(options.live), liveEnv());
      try {
        const transcript = await chat.pipe(sessionLines());
        return { transcript, offered: [], issues: readIssues(), configMatchesPage };
      } finally {
        await chat.close();
      }
    }
    const model = await startScriptedModel(RULES);
    // --trusted applies to the tracker server; the scratch project needs its own trust decision.
    const chat = ChatSession.start(ws, ["--backend", "gateway", "--trust-directory", "trusted"], model.env);
    try {
      const transcript = await chat.pipe(sessionLines());
      const offered = model.exchanges.map((exchange) => ({
        rule: exchange.rule,
        tools: exchange.request.tools.filter((tool) => tool.startsWith("tracker_")).sort()
      }));
      return { transcript, offered, issues: readIssues(), configMatchesPage };
    } finally {
      await chat.close();
      await model.close();
    }
  } finally {
    ws.cleanup();
  }
}


/** The run as the page prints it. */
export function describe(run: TriageRun): string[] {
  const out: string[] = [];
  const offeredTo = (prefix: string) => run.offered.find((entry) => entry.rule.startsWith(prefix))?.tools ?? [];
  for (const { line, records } of run.transcript) {
    const record = records[records.length - 1]!;
    if (line === "/mcp") {
      const [server] = at(record, "mcp.diagnostics") as { name: string; trusted: boolean; toolNames: string[]; deselectedToolNames?: string[] }[];
      out.push(`/mcp: ${server!.name}, trusted ${server!.trusted}: ${server!.toolNames.join(", ")}`);
      out.push(`  kept out by per-tool selection: ${(server!.deselectedToolNames ?? []).join(", ")}`);
    } else if (line.startsWith("/delegate")) {
      out.push(`/delegate researcher: ${at(record, "delegate.status")}, scope ${at(record, "delegate.target.scope")}`);
      out.push(`  tracker tools offered to the researcher: ${offeredTo("researcher").join(", ")}`);
      out.push(`  said: ${at(record, "delegate.result")}`);
    } else {
      const results = (record["toolResults"] ?? []) as { name: string; ok: boolean; error?: string }[];
      out.push(`you: ${line}`);
      out.push(`  tracker tools offered to the main agent: ${offeredTo("main agent").join(", ")}`);
      for (const result of results) out.push(`  ${result.name}: ${result.ok ? "ran" : `refused, ${result.error}`}`);
      out.push(`  said: ${record["content"]}`);
    }
  }
  const comments = run.issues.find((issue) => issue.id === "ISS-101")!.comments.length;
  out.push(`tracker.json: ISS-101 has ${comments} comments`);
  return out;
}

if (process.argv[1] === import.meta.filename) {
  const live = process.env["OMEGA_LIVE_MODEL"];
  const run = await main(live ? { live } : {});
  for (const line of describe(run)) console.log(line);
}
