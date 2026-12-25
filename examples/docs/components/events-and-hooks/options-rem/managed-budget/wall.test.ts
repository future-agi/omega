// perTask.maxWallMs counts the time the task works: a task created two minutes ago that has not run yet
// has its whole minute. monthly is not read by the executor.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createManagedAgentSpec, type ManagedBudget } from "@omega/core/harness-os-managed-agents";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main } from "./wall.ts";

const answer = (id: string) => replyExchange(MODELS.openai, { id, text: "Order A-1042 is packed." });

test("the wall-time limit counts the time the task works", async () => {
  const roots: string[] = [];
  const newContext = async (budget: ManagedBudget, createdAt: string) => {
    const ctx = await managedTaskContext("Where is order A-1042?", { budget }, {
      // Every task works longer than the one-millisecond limit of the second one.
      recordModelAttempt: async () => { await setTimeout(20); return "created"; }
    }, createdAt);
    roots.push(ctx.workspace.rootDir);
    return ctx;
  };
  try {
    const { result } = await withReplay({ exchanges: [answer("1"), answer("2"), answer("3")] }, () => main(newContext));
    assert.deepEqual(result, {
      waited: "completed",
      tooLong: "failed: Task exceeded perTask.maxWallMs (1 ms). It used up its time limit of 1 ms. " +
        "To give it more time, raise maxWallMs in the agent's perTask budget.",
      monthlyOnly: "completed"
    });
  } finally {
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
});

test("limits are checked when the spec is made", () => {
  const base = {
    id: "a", name: "A", purpose: "P", accountId: "acct",
    memoryScope: { protocol: "omega-memory-scope-ref/v0" as const, id: "s", scope: "process" as const },
    sandboxPolicy: { kind: "local" as const },
    approvalPolicy: { riskyActions: "deny" as const }
  };
  const spec = createManagedAgentSpec({
    ...base,
    budget: { perTask: { maxTokens: 20_000, maxCostUsd: 0.05, maxWallMs: 60_000 }, monthly: { maxSandboxCpuMs: 3_600_000 } }
  });
  assert.deepEqual(spec.budget, {
    perTask: { maxTokens: 20_000, maxCostUsd: 0.05, maxWallMs: 60_000 },
    monthly: { maxSandboxCpuMs: 3_600_000 }
  });
  assert.throws(() => createManagedAgentSpec({ ...base, budget: { perTask: { maxCostUsd: -1 } } }), { code: "invalid_budget" });
  assert.throws(() => createManagedAgentSpec({ ...base, budget: { perTask: { maxWallMs: 0 } } }), { code: "invalid_budget" });
  assert.throws(() => createManagedAgentSpec({ ...base, budget: { monthly: { maxWallMs: 1.5 } } }), { code: "invalid_budget" });
});
