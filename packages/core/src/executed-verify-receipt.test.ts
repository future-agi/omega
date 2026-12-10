// L06-F01 (+L06-M1, L06-M4): an executed-spec verifier's run receipt says `verified` only when an
// executed check passed. A check that never ran, or a contract that gave the verifier only weak
// existence checks (a missing named deliverable included), is receipted `abstained`.
// Deterministic: a scripted answerer and an injected exec port; no sandbox, no network, no model.
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent } from "./framework.js";
import { AdversarialVerificationExhaustedError, adversarialVerificationAbstentionClaim } from "./adversarial-verify.js";
import { createExecutedAdversarialVerifier } from "./spec-grounded-verify.js";
import type { ModelProvider, ModelRequest, ModelResponse, RunOutput } from "./types.js";

type ExecResult = { stdout: string; stderr: string; exitCode: number };
type Exec = (command: string) => Promise<ExecResult>;

class Answerer implements ModelProvider {
  readonly id = "receipt-answerer";
  readonly supports = ["text"] as const;
  async generate(_request: ModelRequest): Promise<ModelResponse> {
    return { content: "Done." };
  }
}

const WEAK_TASK = "Write report.txt in the working directory.";
const WEAK_CONTRACT = { deliverables: ["report.txt"], properties: [], sizeLimits: [] };
const STATED_TASK = "Write /app/summarize.mjs. Acceptance: `node summarize.mjs` must print total=42.";
const STATED_CONTRACT = {
  deliverables: ["summarize.mjs"],
  statedCheck: { command: "node summarize.mjs", expected: { kind: "equals_text", text: "total=42" } },
  properties: [],
  sizeLimits: []
};

async function runWithExecutedVerifier(task: string, contract: object, exec: Exec): Promise<RunOutput> {
  const verifier = createExecutedAdversarialVerifier({
    generate: async () => "```json\n" + JSON.stringify(contract) + "\n```",
    beginAttempt: async () => ({
      workspaceRoot: mkdtempSync(join(tmpdir(), "omega-receipt-")),
      exec: exec as never,
      dispose: async () => undefined
    })
  });
  return runAgent({ name: "A", instructions: "Answer.", model: "receipt-answerer" }, task, {
    providers: [new Answerer()],
    adversarialVerify: { verifier, maxRetries: 0 }
  } as never);
}

function receipt(output: RunOutput): Record<string, unknown> | undefined {
  return output.metadata?.adversarialVerification as Record<string, unknown> | undefined;
}

describe("executed-spec verifier run receipts (L06-F01)", () => {
  it("a weak-only contract whose deliverable exists is abstained, not verified", async () => {
    const output = await runWithExecutedVerifier(WEAK_TASK, WEAK_CONTRACT, async () => ({ stdout: "OMEGA_EXISTS\n", stderr: "", exitCode: 0 }));
    expect(receipt(output)).toMatchObject({ status: "abstained", capability: "decisive_check", policy: "abstain" });
    expect(receipt(output)?.claim).toBe(adversarialVerificationAbstentionClaim("decisive_check"));
  });

  it("a missing required deliverable is abstained, not verified (L06-M1)", async () => {
    const output = await runWithExecutedVerifier(WEAK_TASK, WEAK_CONTRACT, async () => ({ stdout: "OMEGA_MISSING\n", stderr: "", exitCode: 0 }));
    expect(receipt(output)).toMatchObject({ status: "abstained", capability: "decisive_check" });
  });

  it("an exec port that throws is abstained with the execution capability (P10)", async () => {
    const output = await runWithExecutedVerifier(STATED_TASK, STATED_CONTRACT, async () => {
      throw new Error("sandbox exec crashed");
    });
    expect(receipt(output)).toMatchObject({ status: "abstained", capability: "verifier_execution", policy: "abstain" });
  });

  it("an executed stated check that passes is verified", async () => {
    const output = await runWithExecutedVerifier(STATED_TASK, STATED_CONTRACT, async () => ({ stdout: "OMEGA_EXISTS\nOMEGA_V_OK\n", stderr: "", exitCode: 0 }));
    expect(receipt(output)).toEqual({ status: "verified", mode: "injected" });
  });

  it("an executed stated check that fails is refuted (control)", async () => {
    await expect(
      runWithExecutedVerifier(STATED_TASK, STATED_CONTRACT, async () => ({ stdout: "total=41\n", stderr: "", exitCode: 0 }))
    ).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);
  });
});
