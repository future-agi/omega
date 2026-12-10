import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProvider } from "@omega/core";
import { expect, it, vi } from "vitest";
import { criticProfile } from "./critic-review.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";
import { runAttempts, type AttemptFactory } from "./run-attempts.js";

async function review(limitingBudget?: "tokens" | "dollars") {
  const workdir = await mkdtemp(join(tmpdir(), "swarm-review-budget-"));
  const generate = vi.fn(async () => ({ content: JSON.stringify({ verdict: "PASS", failures: [] }),
    usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } }));
  // The worker makes no model calls: any dispatch or spend belongs to the reviewer.
  const factory: AttemptFactory = ctx => ({
    async runTask(input) {
      const startedAtMs = Date.now();
      await writeFile(join(input.workdir!, "draft.txt"), "ready\n");
      return { taskId: input.taskId, status: "completed", output: "draft ready", turns: 0, toolCalls: 0,
        toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs, endedAtMs: Date.now() };
    },
    createCriticAgent(caps) {
      const provider: ModelProvider = { id: "fixture", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
        hardBudget: { estimateInputTokens: () => limitingBudget === "tokens" ? caps.maxTokens : 5 }, generate };
      return createHarnessAgent({ profile: criticProfile(leanProfile, caps), provider: ctx.wrapProvider(provider),
        sandboxFor: caps.sandboxFor, traceSinks: caps.traceSinks, env: {} });
    },
  });
  try {
    const { attempts } = await runAttempts(factory, { taskId: "draft", goal: "Write a ready draft", workdir }, {
      attempts: 1, swarm: { critic: "review" }, graderPaths: [], budgetMs: 10_000,
      budgetUsd: limitingBudget === "dollars" ? 0.000001 : 1,
      priceTable: { fixture: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } },
    });
    return { attempts, generate };
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
}

it("promotes a PASS under both review budgets and receipts the physical response", async () => {
  const { attempts, generate } = await review();
  expect(generate).toHaveBeenCalledTimes(1);
  expect(attempts.swarm).toMatchObject({ promotedIndex: 0, criticChecksRun: 1,
    perAttempt: [{ status: "passed-critic", criticTurns: 1, criticTokens: 7 }] });
  expect(attempts.perAttempt[0]!.costUsd).toBeCloseTo(7 / 1_000_000, 12);
});

it.each(["tokens", "dollars"] as const)("refuses an unaffordable review before dispatch when limited by %s", async budget => {
  const { attempts, generate } = await review(budget);
  expect(generate).not.toHaveBeenCalled();
  expect(attempts.swarm).toMatchObject({ promotedIndex: -1, criticChecksRun: 1,
    perAttempt: [{ criticTokens: 0 }] });
  expect(attempts.perAttempt[0]!.costUsd).toBe(0);
});
