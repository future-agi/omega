// The command behind "Check that it works" on "Run an experiment": run the project's experiment
// script on a scratch copy of the example project against a stand-in model, which follows only the
// rules each version's instructions state, and print what the script printed and the variants file
// it wrote. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { fileURLToPath } from "node:url";
import { startChatModel, type ChatRequest } from "../support/chat-model.ts";
import { mask, scratchProject, type CommandRun, type ScratchProject } from "../support/omega-cli.ts";
import { returnsModel } from "../write-an-eval-suite/check.ts";

export const PROJECT = fileURLToPath(new URL("./project", import.meta.url));
export const SCRIPT = fileURLToPath(new URL("./project/experiment.sh", import.meta.url));

/** Run `fn` on a scratch copy of the project, with the stand-in model and the env that points at it. */
export async function withReturnsModel<T>(
  fn: (project: ScratchProject, env: Record<string, string>, requests: ChatRequest[]) => Promise<T>
): Promise<T> {
  const model = await startChatModel(returnsModel);
  const project = scratchProject(PROJECT, "omega-experiment-");
  const env = { OMEGA_MODEL_BASE_URL: model.baseUrl, OMEGA_MODEL: "gpt-4o-mini", OMEGA_MODEL_API_KEY: "from-a-secret" };
  try {
    return await fn(project, env, model.requests);
  } finally {
    project.remove();
    await model.close();
  }
}

export async function main(): Promise<{ lines: string[]; run: CommandRun }> {
  return withReturnsModel(async (project, env) => {
    const run = await project.bash("bash experiment.sh", env);
    const lines = [
      "$ bash experiment.sh",
      ...mask(run.stdout).trimEnd().split("\n"),
      `(exit ${run.exit})`,
      `.omega/experiment/baseline.json: ${project.read(".omega/experiment/baseline.json").trim()}`,
      `.omega/experiment/variants.json: ${project.read(".omega/experiment/variants.json").trim()}`
    ];
    for (const line of lines) console.log(line);
    return { lines, run };
  });
}

if (process.argv[1] === import.meta.filename) await main();
