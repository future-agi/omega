// perTask.maxWallMs counts from the task's createdAt: a task created two minutes ago with a one-minute
// limit fails with budget_exceeded before any model call. monthly is not read by the executor.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { createManagedAgentSpec, type ManagedBudget } from "@omega/core/harness-os-managed-agents";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main } from "./wall.ts";

const answer = (id: string) => replyExchange(MODELS.openai, { id, text: "Order A-1042 is packed." });

test("the wall-time limit counts from the task's creation", async () => {
  const roots: string[] = [];
  const newContext = async (budget: ManagedBudget, createdAt: string) => {
    const ctx = await managedTaskContext("Where is order A-1042?", { budget }, {}, createdAt);
    roots.push(ctx.workspace.rootDir);
    return ctx;
  };
  try {
    const { result, requests } = await withReplay({ exchanges: [answer("1"), answer("2")] }, () => main(newContext));
    assert.deepEqual(result, {
      fresh: "completed",
      late: "failed: Task exceeded perTask.maxWallMs (60000 ms).",
      monthlyOnly: "completed"
    });
    assert.equal(requests.length, 2, "the late task made no model call");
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
