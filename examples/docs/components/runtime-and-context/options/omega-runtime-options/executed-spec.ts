// ExecutedSpecAdversarialVerifyRuntimeOptions and executedVerifierTaskEligibility, on a host whose
// sandbox cannot make an isolated verification attempt: what each setting does with the answer.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent, type RunAgentOptions } from "@omega/core";

export const CASES: Record<string, RunAgentOptions> = {
  "isolationUnavailable block": {
    adversarialVerify: { mode: "executed_spec", maxRetries: 0 } // (1)
  },
  "isolationUnavailable abstain": {
    adversarialVerify: { mode: "executed_spec", isolationUnavailable: "abstain" } // (2)
  },
  "task not eligible": {
    adversarialVerify: { mode: "executed_spec" },
    executedVerifierTaskEligibility: (goal) => !/^What\b/.test(goal) // (3)
  }
};

export async function main(label: keyof typeof CASES) {
  const root = await mkdtemp(join(tmpdir(), "omega-verify-"));
  try {
    const result = await runAgent(
      {
        name: "Builder",
        instructions: "Do the task in the workspace.",
        model: "openai:gpt-4o-mini",
        sandbox: { mode: "local", root } // (4)
      },
      label === "task not eligible" ? "What does hello.txt hold?" : "Create hello.txt holding hi.",
      CASES[label]
    );
    const receipt = result.metadata?.adversarialVerification as Record<string, string>;
    return `${label}: ${receipt.status} (${receipt.capability})`;
  } catch (error) {
    return `${label}: ${(error as Error).name}`;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
