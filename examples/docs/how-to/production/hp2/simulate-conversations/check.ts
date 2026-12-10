// The command behind "Check that it works" on "Simulate conversations": play the scenario with the
// project's script against a stand-in model, first with the spec's memory block removed, then as
// committed. The stand-in answers a follow-up with the order number only when the system prompt
// holds it, which is where the runtime puts what it recalls. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { fileURLToPath } from "node:url";
import { startChatModel, type ChatRequest } from "../support/chat-model.ts";
import { mask, scratchProject, type CommandRun, type ScratchProject } from "../support/omega-cli.ts";

export const PROJECT = fileURLToPath(new URL("./project", import.meta.url));
export const SCRIPT = fileURLToPath(new URL("./project/simulate.sh", import.meta.url));

/** The stand-in model: it names the order in a follow-up only when it can see the order number. */
export function orderModel({ system, user }: ChatRequest): string {
  if (/where is my order a-100/i.test(user)) {
    return "Order A-100 left our warehouse on Tuesday and arrives on Thursday.";
  }
  if (/by friday/i.test(user)) {
    return system.includes("A-100")
      ? "If order A-100 has not arrived by Friday, we will refund it in full."
      : "If your order has not arrived by Friday, we will refund it in full.";
  }
  return "Which order do you mean?";
}

/** Run `fn` on a scratch copy of the project, with the stand-in model and the env that points at it. */
export async function withOrderModel<T>(
  fn: (project: ScratchProject, env: Record<string, string>, requests: ChatRequest[]) => Promise<T>
): Promise<T> {
  const model = await startChatModel(orderModel);
  const project = scratchProject(PROJECT, "omega-simulate-");
  const env = { OMEGA_MODEL_BASE_URL: model.baseUrl, OMEGA_MODEL: "gpt-4o-mini", OMEGA_MODEL_API_KEY: "from-a-secret" };
  try {
    return await fn(project, env, model.requests);
  } finally {
    project.remove();
    await model.close();
  }
}

/** The committed spec without its memory block. */
export function withoutMemory(project: ScratchProject): void {
  const { memory: _memory, ...spec } = project.readJson<Record<string, unknown>>("omega.agent.json");
  project.write("omega.agent.json", `${JSON.stringify(spec, null, 2)}\n`);
}

function show(run: CommandRun, lines: string[]): void {
  lines.push(...mask(run.stdout).trimEnd().split("\n"), `(exit ${run.exit})`);
}

export async function main(): Promise<{ lines: string[]; runs: CommandRun[] }> {
  const lines: string[] = [];
  const runs: CommandRun[] = [];
  await withOrderModel(async (project, env) => {
    withoutMemory(project);
    lines.push("$ bash simulate.sh   # with the memory block removed from the spec");
    const run = await project.bash("bash simulate.sh", env);
    show(run, lines);
    runs.push(run);
  });
  await withOrderModel(async (project, env) => {
    lines.push("$ bash simulate.sh");
    const run = await project.bash("bash simulate.sh", env);
    show(run, lines);
    runs.push(run);
  });
  for (const line of lines) console.log(line);
  return { lines, runs };
}

if (process.argv[1] === import.meta.filename) await main();
