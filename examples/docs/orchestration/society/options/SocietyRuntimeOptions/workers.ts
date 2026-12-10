// SocietyRuntimeOptions: workerProvider, workerExecutor, placeholderWorkers, workerCriterionVerifier and
// workerExecutorSpendLedgerId. Who runs a member, what counts as done, and the spend-ledger check.
import { createHash } from "node:crypto";
import {
  createMockDecompositionProvider,
  createProviderFromModel,
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  runSociety,
  type SocietyRunResult,
  type SocietyRuntimeOptions
} from "@omega/core";
import { base, CANDIDATES, GOAL, PLAN, runs } from "../crew.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const receiptsOf = (result: SocietyRunResult) =>
  (result.criterionVerificationReceipts ?? []).map((r) => `${r.subtaskId}:${r.status}`);

export async function main() {
  const { workerExecutor: _work, ...noWorker } = base();
  const refused = await runSociety(GOAL, CANDIDATES, {}, noWorker).catch((error: Error) => error.message); // (1)
  const nobody = await runSociety(GOAL, CANDIDATES, {}, { ...noWorker, placeholderWorkers: true });

  const checked = await runSociety(GOAL, CANDIDATES, {}, {
    ...base(),
    workerCriterionVerifier: async ({ subtaskId, artifact }) => // (2)
      subtaskId === "research"
        ? {
            satisfied: true,
            reason: "the fetch tool returned both pages",
            evidence: [{ toolResultId: "t1", toolName: "fetch", resultSha256: sha256(artifact) }]
          }
        : { satisfied: false, reason: "no tool evidence for the review", evidence: [] }
  });

  const ledger = createSpendBudgetLedger({ id: "research-budget", policy: { maxRunUsd: 1 } });
  const budgeted = (options: Partial<SocietyRuntimeOptions>) =>
    runSociety(GOAL, CANDIDATES, {}, {
      ...base(),
      workerProvider: createSpendBudgetedModelProvider( // (3)
        createProviderFromModel("openai:gpt-4o-mini"),
        ledger
      ),
      ...options
    }).then(runs, (error: Error) => error.message);
  const freePlanner = { ...createMockDecompositionProvider(PLAN), billing: "free" as const }; // (4)

  return {
    refused,
    nobody: { status: nobody.status, merged: nobody.mergedArtifact.split("\n---\n") },
    checked: {
      status: checked.status,
      runs: runs(checked),
      receipts: receiptsOf(checked)
    },
    unproven: await budgeted({ decompositionProvider: freePlanner }),
    unboundPlanner: await budgeted({ workerExecutorSpendLedgerId: ledger.id }),
    proven: await budgeted({
      decompositionProvider: freePlanner,
      workerExecutorSpendLedgerId: ledger.id // (5)
    })
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
