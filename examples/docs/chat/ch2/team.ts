// "A team works a task inside chat", the larger example on the background tasks page. It pipes
// team.session into `omega chat` in a small git project: the chat plans a task tree, a read-only
// researcher lane reads package.json, a coder lane writes CONTRIBUTING.md in its own git worktree,
// a reviewer lane compares the draft with package.json, and `/merge-task` brings the file into the
// project through the approval gate. Run from the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/team.ts
// With no key, a scripted model plays the LLM and everything else is the real chat. With
// OMEGA_LIVE_MODEL=<vendor:model> and that vendor's key set, the same session runs on that model.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ChatSession, at, liveEnv, makeWorkspace, type ChatRecord, type Workspace } from "./chat-driver.ts";
import { startScriptedModel, type ScriptedRequest, type ScriptedRule } from "./scripted-model.ts";

export const SESSION = new URL("./team.session", import.meta.url);

/** The project the team works in: a package whose tests run with `npm test`. */
export const PROJECT_FILES: Record<string, string> = {
  "README.md": "# sum\n\nAdds numbers.\n",
  "package.json": `${JSON.stringify({ name: "sum", type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
  "src/sum.js": "export const sum = (...values) => values.reduce((total, value) => total + value, 0);\n",
  "test/sum.test.js":
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\n' +
    'import { sum } from "../src/sum.js";\n\ntest("adds", () => assert.equal(sum(2, 3), 5));\n'
};

export const CONTRIBUTING = "# Contributing\n\nRun the tests with `npm test` before you open a pull request.\n";

/** The plan the scripted planner returns: the shape the chat's planner asks every model for. */
export const PLAN = {
  mode: "tree",
  rationale: "Find the test command, write the file in a worktree, then review the draft before it is merged.",
  nodes: [
    {
      id: "survey",
      title: "Find how the tests run",
      objective: "Read package.json and report the exact command that runs the tests.",
      role: "researcher",
      lane: "researcher",
      dependsOn: [],
      successCriteria: ["The test command is named, with the file it comes from."],
      expectedEvidence: ["file references"]
    },
    {
      id: "draft",
      title: "Write CONTRIBUTING.md",
      objective: "Write CONTRIBUTING.md telling contributors to run the test command the survey found.",
      role: "coder",
      lane: "coder",
      dependsOn: ["survey"],
      successCriteria: ["CONTRIBUTING.md exists and names the test command."],
      expectedEvidence: ["the file diff"]
    },
    {
      id: "check",
      title: "Review the lanes' evidence",
      objective: "Compare the draft lane's artifact with package.json and list anything not merged yet.",
      role: "reviewer",
      lane: "researcher",
      dependsOn: ["draft"],
      successCriteria: ["The review says whether the draft names the real test command, and what is unmerged."],
      expectedEvidence: ["file references and the lane receipt"]
    }
  ]
};

const inNode = (request: ScriptedRequest, id: string) => request.lastUser.includes(`Node ${id}:`);
const step = (request: ScriptedRequest, n: number) => request.toolResults === n;
const call = (name: string, args: Record<string, unknown>) => ({ toolCall: { name, arguments: args } });
const MERGE = "Review this background-lane artifact";
/** Whether the last tool result says the file was written (a refused write says why instead). */
const wrote = (request: ScriptedRequest) => /"bytes":\s*\d+/.test(request.toolResultTexts.join("\n"));

/** The scripted model's rules: what each member of the team says, in order. */
export const RULES: readonly ScriptedRule[] = [
  {
    name: "planner",
    when: (request) => request.text.includes("Plan this Omega chat task"),
    reply: () => ({ text: JSON.stringify(PLAN) })
  },
  {
    name: "main agent applies the merge",
    when: (request) => request.lastUser.includes(MERGE) && step(request, 0),
    reply: () => call("file_write", { path: "CONTRIBUTING.md", content: CONTRIBUTING })
  },
  {
    name: "main agent reports the merge",
    when: (request) => request.lastUser.includes(MERGE),
    reply: (request) => ({
      text: wrote(request)
        ? "Applied CONTRIBUTING.md from bg-2. It tells contributors to run `npm test`."
        : "The write to CONTRIBUTING.md was refused, so nothing was merged."
    })
  },
  {
    name: "researcher reads package.json",
    when: (request) => inNode(request, "survey") && step(request, 0),
    reply: () => call("file_read", { path: "package.json" })
  },
  {
    name: "researcher reports",
    when: (request) => inNode(request, "survey"),
    reply: () => ({ text: "The tests run with `npm test`: package.json maps `test` to `node --test`." })
  },
  {
    name: "coder writes in its worktree",
    when: (request) => inNode(request, "draft") && step(request, 0),
    reply: () => call("file_write", { path: "CONTRIBUTING.md", content: CONTRIBUTING })
  },
  {
    name: "coder reports",
    when: (request) => inNode(request, "draft"),
    reply: (request) => ({
      text: wrote(request)
        ? "Wrote CONTRIBUTING.md in this lane's worktree; it names `npm test`."
        : "The write to CONTRIBUTING.md was refused; the worktree is unchanged."
    })
  },
  {
    name: "reviewer reads package.json",
    when: (request) => inNode(request, "check") && step(request, 0),
    reply: () => call("file_read", { path: "package.json" })
  },
  {
    name: "reviewer inspects the coder lane",
    when: (request) => inNode(request, "check") && step(request, 1),
    reply: () => call("inspect_background_tasks", { id: "bg-2" })
  },
  {
    name: "reviewer reports",
    when: (request) => inNode(request, "check"),
    reply: (request) => {
      const [pkg = "", lane = ""] = request.toolResultTexts;
      const matches = pkg.includes("node --test") && lane.includes("npm test");
      return {
        text: matches
          ? "bg-2 names `npm test`, which matches package.json. It is not merged yet: run /merge-task bg-2."
          : "The draft does not match package.json; do not merge bg-2."
      };
    }
  }
];

/** The session file's commands, one per line. */
export function sessionLines(): string[] {
  return readFileSync(SESSION, "utf8").split("\n").filter((line) => line.trim().length > 0);
}

/** `OMEGA_LIVE_MODEL=<vendor:model>` as `omega chat` arguments: `--model vendor/model`. */
export function liveChatArgs(spec: string): string[] {
  const at = spec.indexOf(":");
  if (at <= 0 || at === spec.length - 1) throw new Error(`OMEGA_LIVE_MODEL must be <vendor:model>, got ${spec}`);
  const vendor = spec.slice(0, at);
  const model = spec.slice(at + 1);
  return vendor === "vertex" ? ["--backend", "vertex", "--model", model] : ["--model", `${vendor}/${model}`];
}

export interface TeamRun {
  readonly transcript: { line: string; records: ChatRecord[] }[];
  readonly rules: readonly string[];
  readonly contributing: string | undefined;
}

async function runSession(ws: Workspace, args: string[], env: Record<string, string>, lines: string[]) {
  const chat = ChatSession.start(ws, args, env);
  try {
    return await chat.pipe(lines);
  } finally {
    await chat.close();
  }
}

function readProjectFile(ws: Workspace, path: string): string | undefined {
  try {
    return readFileSync(join(ws.project, path), "utf8");
  } catch {
    return undefined;
  }
}

export async function main(options: { live?: string; lines?: string[] } = {}): Promise<TeamRun> {
  const ws = makeWorkspace({ git: true, files: PROJECT_FILES });
  try {
    if (options.live !== undefined) {
      // A real model plans its own tree, so the lane ids differ: stop before /merge-task.
      const lines = sessionLines().slice(0, 3);
      const transcript = await runSession(ws, liveChatArgs(options.live), liveEnv(), lines);
      return { transcript, rules: [], contributing: readProjectFile(ws, "CONTRIBUTING.md") };
    }
    const model = await startScriptedModel(RULES);
    try {
      const transcript = await runSession(ws, ["--backend", "gateway"], model.env, options.lines ?? sessionLines());
      return {
        transcript,
        rules: model.exchanges.map((exchange) => exchange.rule),
        contributing: readProjectFile(ws, "CONTRIBUTING.md")
      };
    } finally {
      await model.close();
    }
  } finally {
    ws.cleanup();
  }
}


interface NodeState {
  readonly id: string;
  readonly role: string;
  readonly lane: string;
  readonly state?: string;
  readonly taskId?: string;
}

interface Task {
  readonly id: string;
  readonly agent: string;
  readonly status: string;
  readonly result?: string;
  readonly executionReceipt?: { readonly tools?: readonly { name: string; ok: boolean; reason?: string }[] };
  readonly artifact?: { readonly scope?: string; readonly worktree?: { readonly branch?: string } };
}

const toolList = (task: Task) =>
  (task.executionReceipt?.tools ?? []).map((tool) => `${tool.name} ${tool.ok ? "ok" : `refused (${tool.reason})`}`);
const branch = (task: Task) =>
  task.artifact?.worktree?.branch?.replace(/chat-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/, "<session>").replace(/-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "-<uuid>");

/** The run as the page prints it: each command, then what its receipt showed. */
export function describe(run: TeamRun): string[] {
  const out: string[] = [];
  for (const { line, records } of run.transcript) {
    const record = records[records.length - 1]!;
    const command = line.split(" ").slice(0, 2).join(" ");
    if (line.startsWith("/mode")) {
      out.push(`${command}: ${at(record, "mode.description")}`);
    } else if (line.startsWith("/task-tree run")) {
      const result = at(record, "taskTree.result") as Record<string, unknown>;
      const plan = result["dispatch"] as { waves: string[][] };
      const nodes = (at(result, "drive.finalStatus.nodes") ?? at(result, "dispatch.nodes")) as NodeState[];
      out.push(`${command}: ${nodes.length} nodes, waves ${plan.waves.map((wave) => wave.join("+")).join(" -> ")}`);
      for (const node of nodes) {
        const lane = `${node.lane} lane`;
        out.push(`  ${node.id.padEnd(7)}${node.role.padEnd(11)}${lane.padEnd(16)}${(node.state ?? "planned").padEnd(14)}${node.taskId ?? ""}`);
      }
      out.push(`  stopped: ${result["stopReason"]}; verified: ${result["verified"]}`);
    } else if (line === "/tasks") {
      for (const task of at(record, "tasks") as Task[]) {
        const scope = task.artifact?.scope === "read-only" ? "read-only" : task.artifact?.worktree ? `worktree ${branch(task)}` : "no artifact yet";
        out.push(`${command}: ${task.id} ${task.agent} ${task.status} (${scope}): ${toolList(task).join(", ")}`);
        if (task.id === "bg-3") out.push(`  said: ${task.result}`);
      }
    } else if (line.startsWith("/merge-task")) {
      const results = record["toolResults"] as { name: string; ok: boolean }[];
      out.push(`${command}: main agent ran ${results.map((result) => `${result.name} ${result.ok ? "ok" : "refused"}`).join(", ") || "no tools"}`);
      out.push(`  said: ${record["content"]}`);
    } else if (line.startsWith("/task-tree drive")) {
      const nodes = at(record, "taskTree.result.finalStatus.nodes") as NodeState[];
      out.push(`${command}: ${nodes.map((node) => `${node.id} ${node.state}`).join(", ")}; complete: ${at(record, "taskTree.result.complete")}`);
    } else if (line === "/task-tree") {
      const tree = at(record, "taskTree") as { complete: boolean; verified: boolean; counts: { done: number; total: number } };
      out.push(`${command}: ${tree.counts.done} of ${tree.counts.total} nodes done; complete: ${tree.complete}; verified: ${tree.verified}`);
    } else if (line === "/diff") {
      const diff = (record["diff"] ?? []) as { path: string; isNew: boolean; added: string[] }[];
      for (const entry of diff) out.push(`${command}: ${entry.path} (${entry.isNew ? "new" : "changed"}, ${entry.added.length} lines added)`);
    }
  }
  return out;
}

if (process.argv[1] === import.meta.filename) {
  const live = process.env["OMEGA_LIVE_MODEL"];
  const run = await main(live ? { live } : {});
  for (const line of describe(run)) console.log(line);
}
