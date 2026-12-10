// "Drive a tree until it is done", on the background tasks page. It pipes until-done.session into
// `omega chat --json` in a small git project. `/task-tree run ... --until-done` keeps driving the tree
// as its lanes settle and prints one record per node state change: a coder lane writes NOTE.md in its
// own worktree, a reviewer that depends on it reads NOTE.md from a read-only checkout of that work, and
// a coordinator sums up. The run ends "not done" because the coder's work waits for merge review, and
// names the command that continues; after `/merge-task bg-1`, `/task-tree drive --until-done` ends
// "done". Run from the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/until-done.ts
// A scripted model plays the LLM; everything else is the real chat.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ChatSession, at, makeWorkspace, type ChatRecord } from "./chat-driver.ts";
import { startScriptedModel, type ScriptedRequest, type ScriptedRule } from "./scripted-model.ts";
import { PROJECT_FILES } from "./team.ts";

export const SESSION = new URL("./until-done.session", import.meta.url);
export const NOTE = "# Note\n\nRun the tests with `npm test`.\n";

/** The plan the scripted planner returns. */
export const PLAN = {
  mode: "tree",
  rationale: "Write the note, check it against package.json, then sum up.",
  nodes: [
    { id: "draft", title: "Write NOTE.md", objective: "Write NOTE.md naming the command that runs the tests.", role: "coder", lane: "coder", dependsOn: [], successCriteria: ["NOTE.md names the test command."], expectedEvidence: ["the file diff"] },
    { id: "check", title: "Check NOTE.md", objective: "Read NOTE.md and say whether it names the test command in package.json.", role: "reviewer", lane: "coder", dependsOn: ["draft"], successCriteria: ["The check says match or mismatch."], expectedEvidence: ["file references"] },
    { id: "final", title: "Sum up", objective: "Say what was written and what is left to merge.", role: "owner", lane: "direct", dependsOn: ["check"], successCriteria: ["A summary."], expectedEvidence: ["lane receipts"] }
  ]
};

const inNode = (request: ScriptedRequest, id: string) => request.lastUser.includes(`Node ${id}:`);
const call = (name: string, args: Record<string, unknown>) => ({ toolCall: { name, arguments: args } });
const MERGE = "Review this background-lane artifact";

export const RULES: readonly ScriptedRule[] = [
  { name: "planner", when: (request) => request.text.includes("Plan this Omega chat task"), reply: () => ({ text: JSON.stringify(PLAN) }) },
  { name: "main agent applies the merge", when: (request) => request.lastUser.includes(MERGE) && request.toolResults === 0, reply: () => call("file_write", { path: "NOTE.md", content: NOTE }) },
  { name: "main agent reports the merge", when: (request) => request.lastUser.includes(MERGE), reply: () => ({ text: "Applied NOTE.md from bg-1." }) },
  { name: "coder writes NOTE.md", when: (request) => inNode(request, "draft") && request.toolResults === 0, reply: () => call("file_write", { path: "NOTE.md", content: NOTE }) },
  { name: "coder reports", when: (request) => inNode(request, "draft"), reply: () => ({ text: "Wrote NOTE.md in this lane's worktree." }) },
  { name: "reviewer reads NOTE.md", when: (request) => inNode(request, "check") && request.toolResults === 0, reply: () => call("file_read", { path: "NOTE.md" }) },
  {
    name: "reviewer reports",
    when: (request) => inNode(request, "check"),
    reply: (request) => ({
      text: request.toolResultTexts.join("\n").includes("npm test")
        ? "NOTE.md names `npm test`, which matches package.json."
        : "NOTE.md is not in this checkout."
    })
  },
  {
    name: "coordinator sums up",
    when: (request) => request.text.includes("omega-chat-direct-decision/v1"),
    reply: () => ({
      text: JSON.stringify({
        protocol: "omega-chat-direct-decision/v1",
        status: "complete",
        decision: "NOTE.md names the test command; it waits for /merge-task bg-1.",
        evidenceUsed: [{ nodeId: "check", summary: "the check read NOTE.md from bg-1's work" }],
        remainingRisks: ["NOTE.md is not merged yet"],
        nextActions: ["/merge-task bg-1"]
      })
    })
  }
];

export function sessionLines(): string[] {
  return readFileSync(SESSION, "utf8").split("\n").filter((line) => line.trim().length > 0);
}

/** The record that ends an `--until-done` command: its outcome. */
const isOutcome = (record: ChatRecord) => at(record, "taskTree.protocol") === "omega-chat-task-tree-until-done/v0";

export interface UntilDoneRun {
  readonly transcript: { line: string; records: ChatRecord[] }[];
  readonly rules: readonly string[];
  readonly note: string | undefined;
}

export async function main(options: { lines?: string[]; extraArgs?: string[] } = {}): Promise<UntilDoneRun> {
  const ws = makeWorkspace({ git: true, files: PROJECT_FILES });
  const model = await startScriptedModel(RULES);
  const chat = ChatSession.start(ws, ["--backend", "gateway"], model.env);
  try {
    const transcript: { line: string; records: ChatRecord[] }[] = [];
    for (const line of options.lines ?? sessionLines()) {
      const full = line.includes("--until-done") && options.extraArgs !== undefined ? `${line} ${options.extraArgs.join(" ")}` : line;
      const until = full.includes("--until-done") ? isOutcome : full.startsWith("/merge-task") ? (record: ChatRecord) => "turn" in record : () => true;
      transcript.push({ line: full, records: await chat.send(full, until, 120_000) });
    }
    let note: string | undefined;
    try { note = readFileSync(join(ws.project, "NOTE.md"), "utf8"); } catch { note = undefined; }
    return { transcript, rules: model.exchanges.map((exchange) => exchange.rule), note };
  } finally {
    await chat.close();
    await model.close();
    ws.cleanup();
  }
}

interface Outcome {
  readonly done: boolean;
  readonly stopReason: string;
  readonly nodesDone: number;
  readonly nodesTotal: number;
  readonly mergePending: readonly { id: string; mergeCommand?: string }[];
  readonly continueCommand?: string;
}

/** The run as the page prints it: the steps each `--until-done` command took and how it ended. */
export function describe(run: UntilDoneRun): string[] {
  const out: string[] = [];
  for (const { line, records } of run.transcript) {
    const command = line.split(" ").slice(0, 2).join(" ");
    if (line.includes("--until-done")) {
      out.push(`${command} --until-done:`);
      for (const record of records) {
        const event = record["taskTreeProgress"] as { kind?: string; index?: number; lane?: string; nodeIds?: string[]; activity?: string } | undefined;
        if (event?.kind === "step") out.push(`  step ${event.index}: ${event.lane === "background" ? "started" : "ran"} ${event.nodeIds?.join(", ")} (${event.lane})`);
        if (event?.kind === "working" && event.activity?.startsWith("step 1:")) out.push(`  ${event.activity}`);
      }
      const outcome = at(records[records.length - 1], "taskTree") as Outcome;
      out.push(`  ${outcome.done ? "done" : `not done (${outcome.stopReason})`}: ${outcome.nodesDone} of ${outcome.nodesTotal} nodes done`);
      for (const node of outcome.mergePending) out.push(`  merge: ${node.id} -> ${node.mergeCommand}`);
      if (outcome.continueCommand !== undefined) out.push(`  continue: ${outcome.continueCommand}`);
    } else if (line === "/tasks") {
      for (const task of at(records[records.length - 1], "tasks") as { id: string; agent: string; status: string; result?: string; artifact?: { scope?: string } }[]) {
        out.push(`${command}: ${task.id} ${task.agent} ${task.status}${task.artifact?.scope === "read-only" ? " (read-only)" : ""}`);
        if (task.agent === "researcher") out.push(`  said: ${task.result}`);
      }
    } else if (line.startsWith("/merge-task")) {
      const record = records[records.length - 1]!;
      const results = record["toolResults"] as { name: string; ok: boolean }[];
      out.push(`${command}: main agent ran ${results.map((result) => `${result.name} ${result.ok ? "ok" : "refused"}`).join(", ")}`);
    }
  }
  return out;
}

if (process.argv[1] === import.meta.filename) {
  for (const line of describe(await main())) console.log(line);
}
