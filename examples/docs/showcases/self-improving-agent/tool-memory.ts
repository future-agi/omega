// The analyst's tool memory on disk: the tools it forged, every version of each, a health score for
// every call, and the promotion ledger that records why each tool was admitted. A new process that
// opens the same directory gets the same tools back before it forges anything.
import { join } from "node:path";
import {
  FileToolHealthStore,
  RuntimeToolForge,
  ToolHealthLedger,
  VersionedFileForgedToolStore,
  buildDefaultForgeProbePlan,
  createForgeGovernedAdmission,
  createIterativeCodegenFromProvider,
  createPromotionLedger,
  type ModelProvider
} from "@omega/core";
import { toolWriter } from "./analyst.ts";

/** The promotion ledger: one hash-chained file for every change the analyst makes to itself. */
export const openLedger = (dir: string, now: () => string) =>
  createPromotionLedger(now, { filePath: join(dir, "promotions.jsonl") });

export function openToolMemory(dir: string, provider: ModelProvider, now: () => string) {
  const ledger = openLedger(dir, now);
  const store = new VersionedFileForgedToolStore(join(dir, "tools.json")); // (1)
  const healthFile = new FileToolHealthStore(join(dir, "tool-health.json"));
  const health = new ToolHealthLedger(healthFile); // (2)
  const forge = new RuntimeToolForge({
    codegen: createIterativeCodegenFromProvider(provider, toolWriter(provider.id)), // (3)
    store,
    health,
    governedAdmission: createForgeGovernedAdmission({ // (4)
      deps: { ledger },
      forgedByAgentId: "latency-analyst",
      buildProbePlan: buildDefaultForgeProbePlan
    }),
    maxForgesPerRun: 1
  });
  return { forge, store, health, ledger };
}
