/**
 * GitHub CI / Review / Merge-Conflict Autofix Loop State Machine.
 * Enforces bounded rounds, hard BigInt micro-USD budget ceilings, flake vs real-failure
 * triage, and mandatory blind verification before marking a PR ready for merge.
 */

import { createHash, randomUUID } from "node:crypto";

export type AutofixState =
  | "idle"
  | "inspecting"
  | "diagnosing"
  | "patching"
  | "verifying"
  | "ready_for_merge"
  | "escalated_hitl"
  | "budget_exhausted"
  | "halted";

export type AutofixFailureKind =
  "ci_lint" | "ci_typecheck" | "ci_test" | "ci_flake" | "review_comment" | "merge_conflict";

export interface AutofixSignal {
  readonly kind: AutofixFailureKind;
  readonly summary: string;
  readonly files: readonly string[];
  readonly logExcerpt?: string;
}

export interface AutofixPatchAttempt {
  readonly round: number;
  readonly patchAuthorId: string;
  readonly verifierId: string;
  readonly filesTouched: readonly string[];
  readonly estimatedCostMicroUsd: bigint;
  readonly action: "apply_patch" | "rerun_flake" | "rebase_conflict";
  readonly verifierPassed: boolean;
  readonly notes?: string;
}

export interface AutofixTransitionRecord {
  readonly seq: number;
  readonly from: AutofixState;
  readonly to: AutofixState;
  readonly round: number;
  readonly reason: string;
  readonly timestamp: string;
}

export interface AutofixLoopConfig {
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly maxRounds?: number;
  readonly budgetCapMicroUsd: bigint;
}

export interface AutofixRunInput {
  readonly config: AutofixLoopConfig;
  readonly signals: readonly AutofixSignal[];
  readonly solver: (
    round: number,
    signals: readonly AutofixSignal[],
    remainingBudgetMicroUsd: bigint,
  ) => Promise<AutofixPatchAttempt | null> | AutofixPatchAttempt | null;
}

export interface AutofixLoopReceipt {
  readonly runId: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly finalState: AutofixState;
  readonly roundsExecuted: number;
  readonly budgetCapMicroUsd: bigint;
  readonly budgetSpentMicroUsd: bigint;
  readonly budgetOvershootMicroUsd: bigint;
  readonly signalsClassified: Readonly<Record<AutofixFailureKind, number>>;
  readonly attempts: readonly AutofixPatchAttempt[];
  readonly transitions: readonly AutofixTransitionRecord[];
  readonly receiptSha256: string;
}

const DEFAULT_MAX_ROUNDS = 5;

function ownField<T extends object, K extends keyof T>(obj: T, key: K): T[K] | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/** Classify raw CI log or review text into a structured autofix signal kind. */
export function classifyAutofixSignal(text: string): AutofixFailureKind {
  const lower = text.toLowerCase();
  if (lower.includes("merge conflict") || lower.includes("<<<<<<<")) {
    return "merge_conflict";
  }
  if (
    lower.includes("runner has received a shutdown signal") ||
    lower.includes("econnreset") ||
    lower.includes("etimedout") ||
    lower.includes("rate limit")
  ) {
    return "ci_flake";
  }
  if (lower.includes("error ts") || lower.includes("typecheck") || lower.includes("mypy")) {
    return "ci_typecheck";
  }
  if (
    lower.includes("biome") ||
    lower.includes("eslint") ||
    lower.includes("ruff") ||
    lower.includes("format")
  ) {
    return "ci_lint";
  }
  if (lower.includes("review comment") || lower.includes("requested changes")) {
    return "review_comment";
  }
  return "ci_test";
}

function buildEmptyClassificationCounts(): Record<AutofixFailureKind, number> {
  return {
    ci_lint: 0,
    ci_typecheck: 0,
    ci_test: 0,
    ci_flake: 0,
    review_comment: 0,
    merge_conflict: 0,
  };
}

function sealReceipt(parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    hash.update("\u001f");
  }
  return hash.digest("hex");
}

/** Deterministic GitHub CI / Review / Conflict autofix state machine. */
export class SwarmPrAutofixEngine {
  async run(input: AutofixRunInput): Promise<AutofixLoopReceipt> {
    const runId = randomUUID();
    const maxRounds = ownField(input.config, "maxRounds") ?? DEFAULT_MAX_ROUNDS;
    const budgetCap = input.config.budgetCapMicroUsd;
    if (budgetCap < 0n) {
      throw new RangeError("budgetCapMicroUsd must be non-negative.");
    }

    let state: AutofixState = "idle";
    let spent = 0n;
    let round = 0;
    let seq = 0;
    const transitions: AutofixTransitionRecord[] = [];
    const attempts: AutofixPatchAttempt[] = [];
    const counts = buildEmptyClassificationCounts();

    const transition = (to: AutofixState, reason: string): void => {
      seq += 1;
      transitions.push({
        seq,
        from: state,
        to,
        round,
        reason,
        timestamp: new Date().toISOString(),
      });
      state = to;
    };

    transition("inspecting", `Inspecting ${input.signals.length} PR signal(s).`);

    for (const signal of input.signals) {
      counts[signal.kind] += 1;
    }

    if (input.signals.length === 0) {
      transition("ready_for_merge", "No CI, review, or merge-conflict signals detected.");
    } else {
      transition("diagnosing", "Classified signals across CI, review, and conflict queues.");

      while (round < maxRounds) {
        round += 1;
        const remaining = budgetCap - spent;
        if (remaining <= 0n) {
          transition("budget_exhausted", "Remaining micro-USD budget is zero before round start.");
          break;
        }

        transition("patching", `Executing autofix round ${round}/${maxRounds}.`);
        const attempt = await input.solver(round, input.signals, remaining);
        if (attempt === null) {
          transition("escalated_hitl", `Solver requested human handoff on round ${round}.`);
          break;
        }

        if (attempt.estimatedCostMicroUsd < 0n) {
          transition("halted", "Rejected negative attempt cost.");
          break;
        }
        if (spent + attempt.estimatedCostMicroUsd > budgetCap) {
          transition(
            "budget_exhausted",
            `Round ${round} cost (${attempt.estimatedCostMicroUsd} microUSD) exceeds remaining budget (${remaining} microUSD).`,
          );
          break;
        }

        spent += attempt.estimatedCostMicroUsd;
        attempts.push(attempt);

        transition("verifying", `Running blind verification for round ${round}.`);
        const blindSeparated =
          attempt.action === "rerun_flake" ||
          (attempt.patchAuthorId.trim().length > 0 &&
            attempt.verifierId.trim().length > 0 &&
            attempt.patchAuthorId !== attempt.verifierId);

        if (!blindSeparated) {
          transition(
            "escalated_hitl",
            `Round ${round} rejected: blind verifier must differ from patch author.`,
          );
          break;
        }

        if (attempt.verifierPassed) {
          transition("ready_for_merge", `Round ${round} verified cleanly (${attempt.action}).`);
          break;
        }

        if (round >= maxRounds) {
          transition(
            "escalated_hitl",
            `Reached maxRounds (${maxRounds}) without green verification.`,
          );
          break;
        }

        transition(
          "diagnosing",
          `Round ${round} verification failed; re-diagnosing for next round.`,
        );
      }
    }

    const overshoot = spent > budgetCap ? spent - budgetCap : 0n;
    const receiptSha256 = sealReceipt([
      runId,
      input.config.repo,
      String(input.config.prNumber),
      input.config.headSha,
      state,
      String(round),
      budgetCap.toString(),
      spent.toString(),
      ...transitions.map((item) => `${item.seq}:${item.from}->${item.to}:${item.round}`),
    ]);

    return {
      runId,
      repo: input.config.repo,
      prNumber: input.config.prNumber,
      headSha: input.config.headSha,
      finalState: state,
      roundsExecuted: round,
      budgetCapMicroUsd: budgetCap,
      budgetSpentMicroUsd: spent,
      budgetOvershootMicroUsd: overshoot,
      signalsClassified: counts,
      attempts,
      transitions,
      receiptSha256,
    };
  }
}
