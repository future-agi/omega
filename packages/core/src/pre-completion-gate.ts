/**
 * General Pre-Completion Verification Gate (`PreCompletionVerificationGate`).
 *
 * Runs deterministic pre-exit hygiene checks against an agent session:
 *   1. Optional git patch/diff cleanliness check (`git diff` / `git apply --check`).
 *   2. Optional affected-module test runner hook.
 *   3. Unintended side-effect review prompt built from `MutationLedger`.
 */

import type { MutationLedger, MutationSummary } from "./mutation-ledger.js";

export interface PreCompletionCheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface PreCompletionCommandOutput {
  readonly ok: boolean;
  readonly detail: string;
}

export interface PreCompletionVerificationGateOptions {
  readonly ledger: MutationLedger;
  readonly checkGitPatch?: () => Promise<PreCompletionCommandOutput> | PreCompletionCommandOutput;
  readonly runAffectedTests?: () => Promise<PreCompletionCommandOutput> | PreCompletionCommandOutput;
  readonly allowIrreversibleWithoutNote?: boolean;
}

export interface PreCompletionGateResult {
  readonly passed: boolean;
  readonly checks: readonly PreCompletionCheckResult[];
  readonly mutationSummary: MutationSummary;
  readonly reviewPrompt: string;
}

export class PreCompletionVerificationGate {
  private readonly ledger: MutationLedger;
  private readonly checkGitPatch: PreCompletionVerificationGateOptions["checkGitPatch"];
  private readonly runAffectedTests: PreCompletionVerificationGateOptions["runAffectedTests"];
  private readonly allowIrreversibleWithoutNote: boolean;

  constructor(options: PreCompletionVerificationGateOptions) {
    this.ledger = options.ledger;
    this.checkGitPatch = options.checkGitPatch;
    this.runAffectedTests = options.runAffectedTests;
    this.allowIrreversibleWithoutNote = options.allowIrreversibleWithoutNote ?? true;
  }

  async evaluate(): Promise<PreCompletionGateResult> {
    const checks: PreCompletionCheckResult[] = [];
    const mutationSummary = this.ledger.summarizeMutations();

    if (this.checkGitPatch) {
      const res = await this.checkGitPatch();
      checks.push({ name: "git_patch_check", passed: res.ok, detail: res.detail });
    }

    if (this.runAffectedTests) {
      const res = await this.runAffectedTests();
      checks.push({ name: "affected_tests", passed: res.ok, detail: res.detail });
    }

    const irreversibleOk =
      this.allowIrreversibleWithoutNote || mutationSummary.irreversibleCount === 0;
    checks.push({
      name: "mutation_ledger_hygiene",
      passed: irreversibleOk,
      detail: `${mutationSummary.totalMutations} mutations (${mutationSummary.irreversibleCount} irreversible)`,
    });

    const passed = checks.every((c) => c.passed);
    const reviewPrompt = [
      "Pre-Completion Verification Summary:",
      ...checks.map((c) => `- ${c.name}: ${c.passed ? "PASS" : "FAIL"} (${c.detail})`),
      "",
      "Recorded Mutations:",
      mutationSummary.markdown,
      "",
      "Verify that every recorded mutation is strictly required by the user's request and no unintended side effects remain.",
    ].join("\n");

    return { passed, checks, mutationSummary, reviewPrompt };
  }
}
