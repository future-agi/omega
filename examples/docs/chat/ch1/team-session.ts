// A team session in the terminal agent, driven from a script: delegate to the read-only researcher,
// plan and dispatch a task tree, list the lanes it started, then ask the model to split the work.
// Prints one digest line per record. Run directly, it makes a small git project in a temporary
// directory and runs the session there, because the task tree starts background lanes: never point
// main() at your own checkout. From the repository root:
//   node --import tsx examples/docs/chat/ch1/team-session.ts
import { sandbox } from "./chat-cli.ts";
import { backendArgs, chat, type ChatRecord } from "./drive-chat.ts";

const SESSION = [
  "/delegate researcher list the files here", // (1) a subagent with read-only tools
  "/task-tree run add a CONTRIBUTING file and review it --route elastic", // (2) plan, dispatch
  "/tasks", // (3) the background lanes the tree started
  "split this across agents: write a README and a CONTRIBUTING file" // (4) the model's turn
];

type Options = { cwd: string; env?: NodeJS.ProcessEnv }; // (5) cwd: a scratch git project

export async function main({ cwd, env = process.env }: Options) {
  const records = await chat(cwd, SESSION, { args: backendArgs(env.OMEGA_LIVE_MODEL), env });
  for (const line of digest(records)) console.log(line);
  return records;
}

export function digest(records: readonly ChatRecord[]): string[] {
  const lines: string[] = [];
  for (const record of records) {
    if (record.delegate) {
      const { target, result, mainModelTurn } = record.delegate;
      lines.push(`delegate  ${target.id} (${target.scope})  mainModelTurn=${mainModelTurn}`);
      lines[lines.length - 1] += `  result: ${result}`;
    } else if (record.taskTree) {
      const { phase, verified, dispatch } = record.taskTree.result;
      const waves = dispatch.waves.map((wave: string[]) => `[${wave.join(", ")}]`).join(" -> ");
      lines.push(`taskTree  phase=${phase}  verified=${verified}  waves=${waves}`);
      for (const node of dispatch.nodes) {
        const lane = dispatch.started.find((s: ChatRecord) => s.nodeId === node.id);
        const state = lane ? `started as ${lane.taskId} (${lane.scope})` : "waiting on dependencies";
        lines.push(`  ${node.id}  role=${node.role}  lane=${node.lane}  ${state}`);
      }
    } else if (record.tasks) {
      for (const { id, origin } of record.team.tasks) {
        lines.push(`tasks     ${id}  from=${origin.source}  node=${origin.node.id}`);
      }
    } else if (typeof record.turn === "number") {
      const { classifier } = record.workflow;
      lines.push(`turn ${record.turn}    route=${classifier.route} (${classifier.reason})`);
      for (const { name, ok, error } of record.toolResults) {
        lines.push(`  ${name}  ${ok ? "ok" : error.split(" (")[0]}`);
      }
    }
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) {
  const project = sandbox({ git: true, files: { "README.md": "# Demo\n" } });
  try {
    await main({ cwd: project.project });
  } finally {
    project.dispose();
  }
}
