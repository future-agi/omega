import { describe, expect, it, vi } from "vitest";

import {
  OMEGA_EXECUTED_SPEC_VERIFIER_ISOLATION_CANARY_COMMAND,
  createExecutedAdversarialVerifier,
  type ExecutedAdversarialVerifierOptions
} from "./spec-grounded-verify.js";

const emptyContract = {
  deliverables: [],
  statedCheck: null,
  properties: [],
  sizeLimits: []
};
const passingContract = JSON.stringify({
  ...emptyContract,
  statedCheck: { command: "cat /app/out.txt", expected: { kind: "exit_zero" } }
});
const input = { task: "Verify with `cat /app/out.txt`.", claimedSolution: "done" };

function makeVerifier(options: Omit<ExecutedAdversarialVerifierOptions, "beginAttempt">) {
  const exec = vi.fn(async () => ({ stdout: "OMEGA_V_OK\n", exitCode: 0 }));
  const dispose = vi.fn(async () => {});
  const beginAttempt = vi.fn(async () => ({ workspaceRoot: "/app", exec, dispose }));
  return {
    verifier: createExecutedAdversarialVerifier({ ...options, beginAttempt }),
    beginAttempt,
    exec,
    dispose
  };
}

describe("executed verifier extractor-error provenance", () => {
  it.each(["accept", "block"] as const)("reports verifier_execution when extraction throws with onError %s", async (onError) => {
    const { verifier, beginAttempt } = makeVerifier({
      generate: async () => { throw new Error("private extractor diagnostic"); },
      onError
    });

    const result = await verifier.verify(input);

    expect(result).toMatchObject({
      accept: onError === "accept",
      verdict: "uncertain",
      executedVerificationStatus: "not-run",
      verificationUnavailable: "verifier_execution"
    });
    expect(result.verdict).not.toBe("likely_correct");
    expect(JSON.stringify(result)).not.toContain("private extractor diagnostic");
    if (onError === "block") expect(result.refutation).toMatch(/fail-closed/);
    expect(beginAttempt).not.toHaveBeenCalled();
  });

  it("defaults to a verifier_execution abstention when extraction throws", async () => {
    const { verifier, beginAttempt } = makeVerifier({
      generate: async () => { throw new Error("extractor unavailable"); }
    });

    await expect(verifier.verify(input)).resolves.toMatchObject({
      accept: true,
      verdict: "uncertain",
      executedVerificationStatus: "not-run",
      verificationUnavailable: "verifier_execution"
    });
    expect(beginAttempt).not.toHaveBeenCalled();
  });

  it("recognizes an extractor rejection whose reason is undefined", async () => {
    const { verifier, beginAttempt } = makeVerifier({
      generate: () => Promise.reject(undefined),
      onError: "accept"
    });

    await expect(verifier.verify(input)).resolves.toMatchObject({
      accept: true,
      executedVerificationStatus: "not-run",
      verificationUnavailable: "verifier_execution"
    });
    expect(beginAttempt).not.toHaveBeenCalled();
  });

  it("does not cache the empty fallback after an extractor failure", async () => {
    const generate = vi.fn<ExecutedAdversarialVerifierOptions["generate"]>()
      .mockRejectedValueOnce(new Error("temporarily unavailable"))
      .mockResolvedValue(passingContract);
    const { verifier, beginAttempt, dispose } = makeVerifier({ generate, onError: "accept" });

    await verifier.verify(input);
    const retry = await verifier.verify(input);

    expect(retry).toMatchObject({ accept: true, verdict: "likely_correct", executedVerificationStatus: "passed" });
    expect(retry.verificationUnavailable).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(2);
    expect(beginAttempt).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each(["accept", "block"] as const)("preserves genuine empty-contract abstention with onError %s", async (onError) => {
    const { verifier, exec, dispose } = makeVerifier({
      generate: async () => JSON.stringify(emptyContract),
      onError
    });

    await expect(verifier.verify(input)).resolves.toMatchObject({
      accept: true,
      verdict: "uncertain",
      executedVerificationStatus: "not-run",
      verificationUnavailable: "executable_witness"
    });
    expect(exec.mock.calls).toHaveLength(1);
    expect(exec).toHaveBeenCalledWith(OMEGA_EXECUTED_SPEC_VERIFIER_ISOLATION_CANARY_COMMAND);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each(["accept", "block"] as const)("preserves passing execution and contract caching with onError %s", async (onError) => {
    const generate = vi.fn(async () => passingContract);
    const { verifier, beginAttempt, exec, dispose } = makeVerifier({ generate, onError });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await verifier.verify(input);
      expect(result).toMatchObject({ accept: true, verdict: "likely_correct", executedVerificationStatus: "passed" });
      expect(result.verificationUnavailable).toBeUndefined();
    }
    expect(generate).toHaveBeenCalledTimes(1);
    expect(beginAttempt).toHaveBeenCalledTimes(2);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it("does not enable strict extraction repair for a successful fail-open contract", async () => {
    const requirement = "Support interactive programs without terminating the shell.";
    const generate = vi.fn(async () => JSON.stringify({ ...emptyContract, requiredMechanisms: [requirement] }));
    const { verifier } = makeVerifier({ generate, onError: "accept" });

    const result = await verifier.verify({ task: requirement, claimedSolution: "done" });

    expect(generate).toHaveBeenCalledTimes(1);
    expect(result.requirementToCheckEvidence).toEqual([{ requirement, status: "unverified" }]);
    expect(result.verificationUnavailable).not.toBe("verifier_execution");
  });

  it("preserves successful extraction when optional strict repair throws", async () => {
    const requirement = "Support interactive programs without terminating the shell.";
    const generate = vi.fn<ExecutedAdversarialVerifierOptions["generate"]>()
      .mockResolvedValueOnce(JSON.stringify({ ...emptyContract, requiredMechanisms: [requirement] }))
      .mockRejectedValueOnce(new Error("repair unavailable"));
    const { verifier, beginAttempt, dispose } = makeVerifier({ generate, onError: "block" });

    const result = await verifier.verify({ task: requirement, claimedSolution: "done" });

    expect(generate).toHaveBeenCalledTimes(2);
    expect(result.requirementToCheckEvidence).toEqual([{ requirement, status: "unverified" }]);
    expect(result.verificationUnavailable).not.toBe("verifier_execution");
    expect(beginAttempt).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("keeps staging failure fail-closed without changing lifecycle provenance", async () => {
    const verifier = createExecutedAdversarialVerifier({
      generate: async () => passingContract,
      beginAttempt: async () => { throw new Error("private staging diagnostic"); },
      onError: "accept"
    });

    const result = await verifier.verify(input);

    expect(result).toMatchObject({ accept: false, verdict: "uncertain", executedVerificationStatus: "not-run" });
    expect(result.verificationUnavailable).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("private staging diagnostic");
  });
});
