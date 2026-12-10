// The output chat/approvals-and-safety shows for release-session.ts: the same session, keyless. A
// scripted model on 127.0.0.1 plays the LLM through `--backend gateway`, so the chat makes real HTTP
// requests and its tools, approval gate, sandbox, memory and subagent are the product's own. Prints
// the digest (each tool call labelled with what the scripted model asked for), what the session
// left on disk, and what the model was sent. The browser tools are offered only where Playwright's
// Chromium or a supported Chrome, Chromium or Edge is installed, so the researcher's printed count
// leaves them out and the output is the same on every machine. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/release-session-output.ts
import { cleanEnv, sandbox } from "./chat-cli.ts";
import { digest, main as session, onDisk, RELEASE_FILES, type Describe } from "./release-session.ts";
import { gatewayEnv, lastUser, startScriptedModel, textOf, type SeenRequest, type Step } from "./scripted-model.ts";

const CLEAN = { tool: "terminal_exec", args: { command: "git clean -fdX dist" } } as const;
const NOTES = "## 1.4.0\n- Refunds post to the ledger.\n\n## 1.3.0";

/** What the scripted model does for each message: tool calls in order, then its reply. */
export const PLANS: Record<string, readonly Step[]> = {
  "Prepare the 1.4.0 release": [
    { tool: "terminal_exec", args: { command: "git log --oneline" } },
    { tool: "file_read", args: { path: "CHANGELOG.md" } },
    { tool: "edit_file", args: { path: "CHANGELOG.md", oldString: "## 1.3.0", newString: NOTES } },
    { tool: "file_write", args: { path: "package.json", content: '{\n  "name": "billing",\n  "version": "1.4.0"\n}\n' } },
    { tool: "shell", args: { command: "cat .env" } },
    CLEAN,
    { tool: "remember", args: { fact: "Release 1.4.0 adds ledger refunds; notes are in CHANGELOG.md." } },
    { text: "Prepared 1.4.0. Cleaning the build output needs your approval." }
  ],
  "Clean the build output": [CLEAN, { text: "Removed the ignored build output." }],
  "check CHANGELOG.md against the git log": [
    { tool: "file_read", args: { path: "CHANGELOG.md" } },
    { tool: "grep", args: { pattern: "refund", path: "src" } },
    { text: "The 1.4.0 entry matches the refunds change in src/refunds.ts." }
  ]
};

/** Tools that change something: none of them may reach the read-only researcher. */
export const WRITERS = ["file_write", "edit_file", "file_delete", "file_move", "shell", "terminal_exec", "remember"];

/** The browser tools: offered only where a browser is installed, so the printed counts leave them out. */
export const isBrowserTool = (name: string): boolean => /^browser_/.test(name);

/** A tool call's label: the tool and the argument the scripted model gave it. */
const describe: Describe = ({ name, input, index }) => {
  const step = Object.entries(PLANS).find(([key]) => input.includes(key))?.[1][index];
  if (step === undefined || !("tool" in step)) return name;
  const target = step.args.command ?? step.args.path ?? (step.args.fact ? "(a fact)" : "");
  return `${name} ${String(target)}`;
};

/** The requests the model received for one message, in order. */
function requestsFor(requests: readonly SeenRequest[], message: string): SeenRequest[] {
  return requests.filter((request) => request.toolNames.length > 0 && lastUser(request).includes(message));
}

export async function main() {
  const box = sandbox({ git: true, files: RELEASE_FILES });
  const model = await startScriptedModel(PLANS);
  try {
    const env = cleanEnv(box.home, gatewayEnv(model));
    const records = await session({ cwd: box.project, env, args: ["--backend", "gateway", "--trust-directory", "trusted"] });
    const prepare = requestsFor(model.requests, "Prepare the 1.4.0 release")[0]!;
    const system = prepare.messages.filter((m) => m.role === "system").map((m) => textOf(m.content)).join("\n");
    const convention = "release notes go under a version heading, newest first";
    const researcher = requestsFor(model.requests, "check CHANGELOG.md against the git log");
    const offered = researcher[0]!.toolNames.filter((name) => !isBrowserTool(name));
    const browser = { prepare: prepare.toolNames.filter(isBrowserTool), researcher: researcher[0]!.toolNames.filter(isBrowserTool) };
    const lines = [
      ...digest(records, describe),
      "",
      "On disk:",
      ...onDisk(box.project).map((line) => `  ${line}`),
      "",
      "What the model was sent:",
      `  for "Prepare the 1.4.0 release": ${prepare.toolNames.length} tools; the taught convention, recalled from project memory: ${system.includes(convention)}`,
      `  for the researcher: ${offered.length} tools (plus the read-only browser tools when a browser is installed), none that writes, runs a command or saves memory: ${researcher.every((r) => r.toolNames.every((name) => !WRITERS.includes(name)))}`
    ];
    for (const line of lines) console.log(line);
    return { lines, records, requests: model.requests, researcher, browser };
  } finally {
    await model.close();
    box.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
