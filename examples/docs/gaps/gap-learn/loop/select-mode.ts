// The learning loop: choose the smallest adaptation that can fix a weakness. Each weakness cluster
// names its capability, how much curated evidence exists, and what kind of failure it is.
import { selectOmegaAdaptationMode, type OmegaWeaknessCluster } from "@omega/core";

const reasoning = (examples: number): OmegaWeaknessCluster => ({
  capability: "invoices", failureCount: examples, evidenceVolume: examples, isReasoningPattern: true
});
export const CLUSTERS: Record<string, OmegaWeaknessCluster> = {
  "missing facts": {
    capability: "shipping", failureCount: 5, evidenceVolume: 5, isKnowledgeGap: true
  },
  "wrong tool path": {
    capability: "orders", failureCount: 4, evidenceVolume: 4, isToolPathError: true
  },
  "reasoning, 12 examples": reasoning(12),
  "reasoning, 60 examples": reasoning(60),
  "reasoning, 60, high risk": { ...reasoning(60), regressionRiskTier: "high" } // (1)
};

export async function main() {
  const selections = Object.entries(CLUSTERS).map(([label, cluster]) => {
    const selection = selectOmegaAdaptationMode({ cluster, at: "2026-09-27T09:00:00.000Z" });
    const bar = selection.bakeEvidenceThreshold;
    console.log(`${label.padEnd(25)} ${selection.mode} (bake bar ${bar})`);
    return selection;
  });
  console.log(`next step up: ${selections[2]!.escalationGuard}`); // (2)
  return selections;
}

if (process.argv[1] === import.meta.filename) await main();
