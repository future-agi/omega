// Serve mode, S1b: the agent's instructions, version by version, as prompt versions on the same `omega serve`
// (its prompt routes, GET/POST /studio/v1/prompts/{id}/versions), with the shipped CLI: `omega prompt version`
// writes each one into a local prompt store, then `omega prompt push` sends them to OMEGA_RUNS_SERVER. A version's
// tools are in its metadata, so a step that changes only the tools (step 2's fallback, step 4's forged tool) is a
// version too. `omega prompt diff --prompt-id <id> --from <v> --to <v> --server ... --token-file ...` diffs two.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { omega, type StepReport } from "./journey.ts";
import type { ServeSession } from "./serve-mode.ts";

/** The prompt the journey's versions are pushed to. */
export const PROMPT_ID = "brightdesk-support:instructions";

export interface PromptVersionPlan { readonly label: string; readonly instructions: string; readonly tools: readonly string[] }

/**
 * The versions to push, oldest first: the step-1 agent, then each step's agent where its instructions or tools
 * changed (step 2's promoted fallback, step 3's adopted instructions, step 4's forged tool, which step 5 deploys as
 * v0), then step 5's promoted v1. A step that changed nothing adds no version.
 */
export function promptVersionPlan(
  versions: readonly { readonly step: number; readonly instructions: string; readonly tools: readonly string[] }[],
  step5Report: StepReport | undefined
): PromptVersionPlan[] {
  const plan: PromptVersionPlan[] = [];
  const same = (a: PromptVersionPlan | undefined, instructions: string, tools: readonly string[]) =>
    a !== undefined && a.instructions === instructions && JSON.stringify(a.tools) === JSON.stringify(tools);
  const what: Record<number, string> = { 1: "step1 agent", 2: "step2 promoted", 3: "step3 adopted", 4: "step4 forged tool" };
  for (const v of versions) {
    if (v.step > 4 || same(plan.at(-1), v.instructions, v.tools)) continue;
    plan.push({ label: what[v.step] ?? `step${v.step}`, instructions: v.instructions, tools: v.tools });
  }
  const step5 = step5Report?.data["versions"] as { v0: { instructions: string; tools: string[] }; v1: { instructions: string; tools: string[] } } | undefined;
  if (step5 !== undefined) {
    const last = plan.at(-1);
    if (same(last, step5.v0.instructions, step5.v0.tools)) plan[plan.length - 1] = { ...last!, label: `${last!.label} = v0` };
    else plan.push({ label: "v0", ...step5.v0 });
    if (!same(plan.at(-1), step5.v1.instructions, step5.v1.tools)) plan.push({ label: "v1 promoted", ...step5.v1 });
  }
  return plan;
}

/** Push the plan to the session's server; returns the line that says what was pushed. */
export async function pushPromptVersions(
  serve: ServeSession,
  versions: readonly { readonly step: number; readonly instructions: string; readonly tools: readonly string[] }[],
  step5Report: StepReport | undefined,
  home: string
): Promise<string> {
  const plan = promptVersionPlan(versions, step5Report);
  if (plan.length === 0) return "no prompt versions to push";
  const dir = mkdtempSync(join(tmpdir(), "omega-rsi-journey-prompts-"));
  try {
    const env = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1", OMEGA_RUNS_SERVER: serve.config.server, OMEGA_RUNS_TOKEN_FILE: serve.config.tokenFile };
    const store = join(dir, "prompts.json");
    for (const [i, version] of plan.entries()) {
      const file = join(dir, `v${i}.txt`);
      writeFileSync(file, version.instructions);
      const made = await omega(["prompt", "version", "--name", "Brightdesk support instructions", "--prompt-id", PROMPT_ID, "--role", "system",
        "--template-file", file, "--label", version.label, "--metadata", JSON.stringify({ tools: version.tools }), "--store", store, "--json"], dir, env, 60_000);
      if (made.exit !== 0) throw new Error(`omega prompt version (${version.label}) exited ${made.exit}: ${made.stderr.trim().split("\n")[0] ?? ""}`);
    }
    const pushed = await omega(["prompt", "push", "--prompt-id", PROMPT_ID, "--store", store, "--json"], dir, env, 120_000);
    if (pushed.exit !== 0) throw new Error(`omega prompt push exited ${pushed.exit}: ${(pushed.stderr || pushed.stdout).trim().split("\n")[0] ?? ""}`);
    const sent = (JSON.parse(pushed.stdout.trim().split("\n").at(-1) ?? "{}") as { prompts?: { versions?: unknown[] }[] }).prompts?.[0]?.versions?.length ?? 0;
    return `${sent} prompt versions pushed to prompt ${PROMPT_ID} (${plan.map((p) => p.label).join(", ")})`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
