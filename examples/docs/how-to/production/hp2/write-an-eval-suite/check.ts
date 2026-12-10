// The command behind "Check that it works" on "Write an eval suite": run the project's CI script
// (`omega eval` on your model) on a scratch copy of the example project against a stand-in model,
// print why the failed case failed, then add the missing rule to the instructions and run it again.
// The stand-in follows only the rules the agent's instructions state, so the instructions really
// decide the score. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { fileURLToPath } from "node:url";
import { startChatModel, type ChatRequest } from "../support/chat-model.ts";
import { mask, scratchProject, type CommandRun, type ScratchProject } from "../support/omega-cli.ts";

export const PROJECT = fileURLToPath(new URL("./project", import.meta.url));
/** The script the steps show, and that CI runs in the project directory. */
export const CI_SCRIPT = fileURLToPath(new URL("./project/ci-eval.sh", import.meta.url));

/** The rule the committed instructions leave out, which the damaged-item case needs. */
export const PHOTO_RULE = "If an item arrived damaged, ask for a photo of the damage.";

/** The stand-in model: it applies a rule only when the instructions state it. */
export function returnsModel({ system, user }: ChatRequest): string {
  if (/cracked|damaged|broken/i.test(user)) {
    return system.includes("photo")
      ? "Sorry it arrived cracked. Please send a photo of the damage and we will send a replacement."
      : "Sorry it arrived cracked. You can return it within 30 days of delivery.";
  }
  if (/refund/i.test(user) && system.includes("original payment method")) {
    return "Your refund goes back to your original payment method within 5 business days.";
  }
  if (/return/i.test(user) && system.includes("30 days")) {
    return "Yes. Returns are accepted within 30 days of delivery, so three weeks is fine.";
  }
  return "Let me check that for you.";
}

/** The provider flags the page shows: the endpoint comes from OMEGA_MODEL_BASE_URL and friends. */
export const PROVIDER_FLAGS = ["--provider", "chat-completions", "--provider-id", "openai:gpt-4o-mini"];
export const EVAL_ARGS = ["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", ...PROVIDER_FLAGS];
/** Step 4's command: the same run, saved as JSON. */
export const JSON_COMMAND =
  "omega eval --spec omega.agent.json --suite omega.eval.json \\\n" +
  "  --provider chat-completions --provider-id openai:gpt-4o-mini --json > result.json";

/** Run `fn` on a scratch copy of the project, with the stand-in model and the env that points at it. */
export async function withReturnsModel<T>(
  fn: (project: ScratchProject, env: Record<string, string>, requests: ChatRequest[]) => Promise<T>
): Promise<T> {
  const model = await startChatModel(returnsModel);
  const project = scratchProject(PROJECT, "omega-eval-suite-");
  const env = { OMEGA_MODEL_BASE_URL: model.baseUrl, OMEGA_MODEL: "gpt-4o-mini", OMEGA_MODEL_API_KEY: "from-a-secret" };
  try {
    return await fn(project, env, model.requests);
  } finally {
    project.remove();
    await model.close();
  }
}

/** What `omega eval --json` prints, as far as the page reads it. */
export type EvalJson = {
  passed: boolean;
  score: number;
  cases: {
    id: string;
    passed: boolean;
    score: number;
    output: string;
    judges: { id: string; passed: boolean; reason: string }[];
  }[];
};

/** For each failed case, the answer it got, then each failed judge as `<case> / <judge>: <reason>`. */
export function failedJudges(result: EvalJson): string[] {
  return result.cases
    .filter((item) => !item.passed)
    .flatMap((item) => [
      `answer: ${item.id}: ${item.output}`,
      ...item.judges.filter((judge) => !judge.passed).map((judge) => `why: ${item.id} / ${judge.id}: ${judge.reason}`)
    ]);
}

/** Print what a command printed, masked, and its exit code. */
function show(run: CommandRun, lines: string[]): void {
  lines.push(...mask(run.stdout).trimEnd().split("\n"), `(exit ${run.exit})`);
}

export async function main(): Promise<{ lines: string[]; runs: CommandRun[] }> {
  return withReturnsModel(async (project, env) => {
    const lines: string[] = [];
    lines.push("$ bash ci-eval.sh");
    const first = await project.bash("bash ci-eval.sh", env);
    show(first, lines);
    await project.bash(JSON_COMMAND, env);
    lines.push("$ omega eval ... --json > result.json", ...failedJudges(project.readJson<EvalJson>("result.json")));
    const spec = project.readJson<{ instructions: string }>("omega.agent.json");
    const fixed = { ...spec, instructions: `${spec.instructions} ${PHOTO_RULE}` };
    project.write("omega.agent.json", `${JSON.stringify(fixed, null, 2)}\n`);
    lines.push("$ bash ci-eval.sh   # after adding the photo rule to the instructions");
    const second = await project.bash("bash ci-eval.sh", env);
    show(second, lines);
    for (const line of lines) console.log(line);
    return { lines, runs: [first, second] };
  });
}

if (process.argv[1] === import.meta.filename) await main();
