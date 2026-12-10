// DelegateSocietyOptions: workerExecutor, verifyNode (with defaultDepth), workerCriterionVerifier,
// workerExecutorSpendLedgerId and sharedMemory. What must hold for executionSucceeded to be true.
import { createHash } from "node:crypto";
import {
  createDelegateSocietyTool,
  createMockDecompositionProvider,
  createProviderFromModel,
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  InMemorySharedMemoryPlanePersistence,
  type DelegateSocietyOptions,
  type ModelProvider
} from "@omega/core";
import { callTool } from "../delegate-call.ts";

const PLAN = ["prices", "limits"].map((id) => ({
  id, objective: `List the ${id} of each tier`, role: "explore", dependsOn: [], successCriterion: id
}));
const members: ModelProvider = {
  id: "members", supports: ["text"], billing: "free", generate: async () => ({ content: "Noted." })
};
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

async function delegate(options: Partial<DelegateSocietyOptions>) {
  const tool = createDelegateSocietyTool({
    workerProvider: members,
    decompositionProvider: { ...createMockDecompositionProvider(PLAN), billing: "free" },
    maxPeerRounds: 0,
    workerExecutor: async ({ subtaskId }) => `${subtaskId}: Starter, Team, Business`, // (1)
    ...options
  });
  const result = await callTool(tool, { task: "Compare the plan tiers" });
  return {
    executionSucceeded: result.executionSucceeded ?? false,
    nodes: result.totalNodes ?? 0,
    helpers: result.subSocietyCount ?? 0,
    terminationReason: result.terminationReason,
    constrained: result.answerConstraint !== undefined,
    memory: result.sharedMemory?.status ?? "-"
  };
}

export async function main() {
  let checks = 0;
  const rejectOnce: DelegateSocietyOptions["verifyNode"] = async () =>
    checks++ === 0 ? { ok: false, reason: "the Business tier has no price" } : { ok: true }; // (2)
  const ledger = createSpendBudgetLedger({ id: "plans-budget", policy: { maxRunUsd: 1 } });
  const budgeted = createSpendBudgetedModelProvider(
    createProviderFromModel("openai:gpt-4o-mini"),
    ledger
  );

  const out = {
    plain: await delegate({}),
    rejectedWithDepth: await delegate({ verifyNode: rejectOnce }),
    rejectedAtDepth0: await (async () => {
      checks = 0;
      return delegate({ verifyNode: rejectOnce, defaultDepth: 0 });
    })(),
    criterion: await delegate({
      defaultDepth: 0,
      workerCriterionVerifier: async ({ subtaskId, artifact }) => // (3)
        subtaskId === "prices"
          ? {
              satisfied: true,
              reason: "the price tool returned every tier",
              evidence: [{ toolResultId: "t1", toolName: "prices", resultSha256: sha256(artifact) }]
            }
          : { satisfied: false, reason: "no tool evidence", evidence: [] }
    }),
    unproven: await delegate({ workerProvider: budgeted }), // (4)
    proven: await delegate({ workerProvider: budgeted, workerExecutorSpendLedgerId: ledger.id }),
    memory: await delegate({
      sharedMemory: {
        tenantId: "acme",
        persistence: new InMemorySharedMemoryPlanePersistence() // (5)
      }
    })
  };
  return out;
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
