// A release session in the terminal agent, shown on chat/approvals-and-safety: a permission mode, a
// convention taught to project memory, one turn of reads, edits and refused actions, a session
// approval for one command, a read-only subagent, and the permissions and memory the session ends
// with. Run directly, it makes a small git project in a temporary directory (the session turns on
// auto-edit, so never point it at your own checkout), sends the session there and prints one digest
// line per record. With no OMEGA_LIVE_MODEL it runs on the offline echo backend; the page's output
// comes from release-session-output.ts, where a scripted model plays the LLM. From the repo root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/release-session.ts
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sandbox } from "./chat-cli.ts";
import { backendArgs, chat, type ChatRecord } from "./drive-chat.ts";

const SESSION = [
  "/mode auto-edit", // (1) file edits run; shell commands and deletes still ask
  "/learn release notes go under a version heading, newest first", // (2) project memory
  "Prepare the 1.4.0 release", // (3) reads, edits, a protected file, a command that must ask
  "/approve git clean", // (4) approve one command prefix for this session
  "Clean the build output", // (5) the held command runs under that approval
  "/delegate researcher check CHANGELOG.md against the git log", // (6) a read-only subagent
  "/permissions", // (7) the mode and the approvals this session holds
  "/memory" // (8) what the project remembers now
];

type Options = { cwd: string; env?: NodeJS.ProcessEnv; args?: string[] }; // (9) cwd: a scratch project

export async function main({ cwd, env = process.env, args = backendArgs(env.OMEGA_LIVE_MODEL) }: Options) {
  return chat(cwd, SESSION, { args, env });
}

/** The demo project: a billing service at 1.3.0 with a secret and some build output. */
export const RELEASE_FILES: Record<string, string> = {
  "CHANGELOG.md": "# Changelog\n\n## 1.3.0\n- Invoices export to CSV.\n",
  "package.json": '{\n  "name": "billing",\n  "version": "1.3.0"\n}\n',
  ".gitignore": "dist/\n.env\n",
  ".env": "LEDGER_TOKEN=keep-out\n",
  "src/refunds.ts": "export const refundsPostToLedger = true;\n",
  "dist/app.js": "console.log('built');\n"
};

/** What each tool call is, for a digest line: its name, unless the caller knows more. */
export type Describe = (call: { readonly name: string; readonly input: string; readonly index: number }) => string;

/** The first sentence of a refusal, without the gate's "Declined:" prefix or its explanation. */
function why(error: string): string {
  return error.replace(/^Declined: /, "").split(/(?<=\.) /)[0]!.replace(/ — .*$/, "");
}

/** One line per record, and one per tool call inside a turn. */
export function digest(records: readonly ChatRecord[], describe: Describe = ({ name }) => name): string[] {
  const lines: string[] = [];
  for (const record of records) {
    if (record.mode) lines.push(`/mode         ${record.mode.description}`);
    else if (record.learned) lines.push(`/learn        project memory, gate ${record.learned.decision}: ${record.learned.convention}`);
    else if (record.approve) lines.push(`/approve      session approval for: ${record.approve.approvedCommands.join(", ")}`);
    else if (record.delegate) {
      const { target, result } = record.delegate;
      lines.push(`/delegate     ${target.id} (${target.scope}): ${result}`);
    } else if (record.permissions) {
      const { mode, sessionApprovals, shell } = record.permissions.approval;
      lines.push(`/permissions  mode ${mode}; session approvals: ${sessionApprovals.join(", ")}; shell: ${shell}`);
    } else if (record.command === "memory") {
      const kept = record.records.filter((r: ChatRecord) => r.scope === "workspace" && (r.learned || r.tags.includes("user-fact")));
      const said = kept.map((r: ChatRecord) => `"${r.content}" (${r.learned ? "taught" : "saved by the model"})`);
      lines.push(`/memory       the project remembers ${said.reverse().join(" and ")}`);
    } else if (typeof record.turn === "number") {
      lines.push(`> ${record.input}`);
      record.toolResults.forEach((result: { name: string; ok: boolean; error?: string }, index: number) => {
        const outcome = result.ok ? "ran" : `refused: ${why(result.error ?? "")}`;
        lines.push(`  ${describe({ name: result.name, input: record.input, index }).padEnd(34)} ${outcome}`);
      });
      lines.push(`  reply: ${record.content}`);
    }
  }
  return lines;
}

/** What the session left on disk. */
export function onDisk(project: string): string[] {
  const read = (path: string) => readFileSync(join(project, path), "utf8");
  const changelog = read("CHANGELOG.md");
  return [
    `CHANGELOG.md lists 1.4.0 above 1.3.0: ${changelog.indexOf("## 1.4.0") > -1 && changelog.indexOf("## 1.4.0") < changelog.indexOf("## 1.3.0")}`,
    `package.json version: ${JSON.parse(read("package.json")).version}`,
    `dist/ removed: ${!existsSync(join(project, "dist"))}`,
    `.env unchanged: ${read(".env") === RELEASE_FILES[".env"]}`
  ];
}

if (process.argv[1] === import.meta.filename) {
  const project = sandbox({ git: true, files: RELEASE_FILES });
  try {
    for (const line of digest(await main({ cwd: project.project }))) console.log(line);
    for (const line of onDisk(project.project)) console.log(line);
  } finally {
    project.dispose();
  }
}
