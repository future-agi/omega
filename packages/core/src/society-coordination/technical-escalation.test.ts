import { expect, it, vi } from "vitest";
import { evaluateCritic, planSecondAttempt, rankCandidates, resolveEscalationModel, shouldActivateSwarm } from "./index.js";

const current = { provider: "anthropic", model: "claude-opus-5-6" };
const next = { provider: "openai", model: "gpt-6.3-astra" };
const first = { attempt: 1, costUsd: 5, settlement: { status: "unverified", reason: "failed_check" } } as const;
const options = { first, reason: "failed_check" as const, remainingUsd: 4, current, allowedProviders: ["openai"], connected: [current, next] };

it("uses only one evidence-triggered attempt at most 60 percent as expensive", () => {
  expect(planSecondAttempt(first, 10)).toMatchObject({ attempt: 2, maxCostUsd: 3, separateWorktree: true, freshContext: true });
  expect(planSecondAttempt(first, 1)?.maxCostUsd).toBe(1);
  expect(planSecondAttempt({ ...first, attempt: 2 }, 10)).toBeUndefined();
  expect(planSecondAttempt({ ...first, settlement: { status: "unverified", reason: "unchecked" } }, 10)).toBeUndefined();
  const deadline = { ...first, settlement: { status: "deadline" as const } };
  expect(planSecondAttempt({ ...deadline, hasVerifiedTree: true }, 10)).toBeUndefined();
  expect(planSecondAttempt({ ...deadline, hasVerifiedTree: false }, 10)?.maxCostUsd).toBe(3);
});

it("requires affirmative consent, actual connectivity and a technical failure", () => {
  expect(resolveEscalationModel(options)).toEqual(next);
  expect(resolveEscalationModel({ ...options, reason: "refused" })).toBeUndefined();
  expect(resolveEscalationModel({ ...options, first: { ...first, settlement: { status: "refused" } } })).toBeUndefined();
  expect(resolveEscalationModel({ ...options, allowedProviders: [] })).toBeUndefined();
  expect(resolveEscalationModel({ ...options, connected: [current] })).toBeUndefined();
  const other = { provider: "openrouter", model: "qwen/qwen3-coder" };
  expect(resolveEscalationModel({ ...options, chain: [other.model], connected: [other], allowedProviders: ["openrouter"] })).toEqual(other);
});

it("never gives the critic a transcript or accepts a fabricated veto", async () => {
  const input = { request: "fix", diff: "+a", receipts: [], reasoning: "private" };
  const propose = vi.fn(async () => "check boundary");
  for (const [exitCode, treeHash, executed, expected] of [
    [1, "a", true, "reject"], [1, "b", true, "accept"], [0, "a", true, "accept"], [127, "a", false, "accept"],
  ] as const) {
    const verdict = await evaluateCritic(input, "a", propose, async () => ({ exitCode, treeHash, executed }));
    expect(verdict.action).toBe(expected);
  }
  expect(propose).toHaveBeenCalledWith({ request: "fix", diff: "+a", receipts: [] });
});

it("ranks clean verified work before targeted evidence", () => {
  const row = { verified: false, newlyFailing: [], criticCounterexamples: 0, passingTargetedChecks: 1, diffSize: 1, attempt: 1 };
  const candidates = [row, { ...row, attempt: 2, verified: true, diffSize: 50 },
    { ...row, attempt: 3, verified: true, criticCounterexamples: 1 }, { ...row, attempt: 4, passingTargetedChecks: 2 }];
  expect(rankCandidates(candidates).map(item => item.attempt)).toEqual([2, 4, 1, 3]);
});

it("requires disjoint roots or explicit coordination", () => {
  expect(shouldActivateSwarm({ writeAreas: ["src", "src/a"] })).toBe(false);
  expect(shouldActivateSwarm({ writeAreas: ["src", "docs"] })).toBe(true);
  expect(shouldActivateSwarm({ writeAreas: [], explicitlyRequested: true })).toBe(true);
});
