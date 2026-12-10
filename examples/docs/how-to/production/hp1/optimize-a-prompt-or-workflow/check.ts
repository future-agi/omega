// The command behind "Check that it works" on "Optimize a prompt or workflow": run `omega optimize`
// on a scratch copy of the example project, against a stand-in OpenAI-compatible model, and print
// what it prints and the instructions it selected, then what improved, the gate that decided and how
// to undo the change. The stand-in follows the rules a system prompt states, so candidates with
// different instructions really score differently. From the root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startChatModel, type ChatRequest } from "../support/local-servers.ts";
import { scratchProject, type CommandRun, type ScratchProject } from "../support/omega-cli.ts";

export const PROJECT = fileURLToPath(new URL("./project", import.meta.url));

/** The stand-in model: it applies a rule only when the system prompt states it. */
export function billingModel({ system, user }: ChatRequest): string {
  if (/person|human/i.test(user) && /escalate/i.test(system)) return "I'm escalating this to a human agent now.";
  if (/charged twice|refund/i.test(user) && system.includes("30 days")) {
    return "Refunds are available within 30 days of purchase; I've opened one for the duplicate charge.";
  }
  if (/cancel/i.test(user)) return "You can cancel any time from Settings > Billing.";
  return "I'm sorry about that. Is there anything else I can help with?";
}

/** The provider flags the page shows; the endpoint comes from OMEGA_MODEL_BASE_URL and friends. */
export const PROVIDER_FLAGS = ["--provider", "chat-completions", "--provider-id", "openai:gpt-4o-mini"];

/** Run `fn` with a stand-in model and a scratch copy of the project, and the env that points at it. */
export async function withBillingModel<T>(
  fn: (project: ScratchProject, env: Record<string, string>, requests: ChatRequest[]) => Promise<T>
): Promise<T> {
  const model = await startChatModel(billingModel);
  const project = scratchProject(PROJECT, "omega-optimize-");
  const env = { OMEGA_MODEL_BASE_URL: model.baseUrl, OMEGA_MODEL: "gpt-4o-mini", OMEGA_MODEL_API_KEY: "from-a-secret-store" };
  try {
    return await fn(project, env, model.requests);
  } finally {
    project.remove();
    await model.close();
  }
}

type Plan = {
  constraints?: { minScore?: number; minImprovement?: number };
  evalSuites?: string[];
  candidates: { id: string; spec?: string }[];
};

/** What improved, which gate decided and how to undo it, read from what `omega optimize` printed and the plan it ran. */
export function outcomeLines(stdout: string, plan: Plan, exit: number | null): string[] {
  const scored = (label: string): [string, string] => {
    const match = new RegExp(`^${label}: (\\S+) score=(\\d+\\.\\d+)$`, "m").exec(stdout);
    if (!match) throw new Error(`omega optimize printed no ${label} line`);
    return [match[1]!, match[2]!];
  };
  const [selectedId, selectedScore] = scored("Selected");
  const [baselineId, baselineScore] = scored("Baseline");
  const status = new RegExp(`^- ${selectedId}: (passed|failed) `, "m").exec(stdout)?.[1];
  const accepted = /^Accepted: yes$/m.test(stdout) && status === "passed";
  const minScore = (plan.constraints?.minScore ?? 0).toFixed(3);
  const minImprovement = (plan.constraints?.minImprovement ?? 0).toFixed(3);
  const gain = (Number(selectedScore) - Number(baselineScore)).toFixed(3);
  const suites = (plan.evalSuites ?? []).join(", ");
  const baselineSpec = plan.candidates[0]?.spec ?? "the first candidate's spec";
  if (!accepted) {
    return [
      `improved: none, ${suites} score stays ${baselineScore} on ${baselineId}, refused`,
      `gate: omega optimize constraints refuse (no candidate passed with minScore ${minScore} and +${minImprovement} over ${baselineId}, exit ${exit})`,
      `rollback: none needed, ${baselineSpec} is still baseline candidate ${baselineId} (score ${baselineScore})`
    ];
  }
  return [
    `improved: ${suites} score ${baselineScore} -> ${selectedScore} (${baselineId} -> ${selectedId})`,
    `gate: omega optimize constraints pass (${selectedId} ${status}, score ${selectedScore} >= minScore ${minScore}, +${gain} >= minImprovement ${minImprovement}, exit ${exit})`,
    `rollback: git revert HEAD (the commit that copied selected.agent.json to ${baselineSpec}) -> restores baseline candidate ${baselineId} (score ${baselineScore})`
  ];
}

export async function main(): Promise<{ lines: string[]; run: CommandRun }> {
  return withBillingModel(async (project, env) => {
    const run = await project.omega(
      ["optimize", "--plan", "omega.optimize.json", "--selected-out", "selected.agent.json", ...PROVIDER_FLAGS],
      env
    );
    const selected = JSON.parse(readFileSync(join(project.dir, "selected.agent.json"), "utf8")) as { instructions: string };
    const plan = JSON.parse(readFileSync(join(project.dir, "omega.optimize.json"), "utf8")) as Plan;
    const lines = [
      ...run.stdout
        .trimEnd()
        .split("\n")
        .filter((line) => !/^(Agent optimization|Optimization):/.test(line)),
      `(exit ${run.exit})`,
      `selected.agent.json instructions: ${selected.instructions}`,
      ...outcomeLines(run.stdout, plan, run.exit)
    ];
    for (const line of lines) console.log(line);
    return { lines, run };
  });
}

if (process.argv[1] === import.meta.filename) await main();
