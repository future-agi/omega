// OmegaAppOptions: `controller`. Labels the runtime controller records in its receipt. They change
// how no run behaves; set them when your deployment compares receipts across builds.
import { createOmega } from "@omega/core";

function attempt(build: () => unknown): string | undefined {
  try {
    build();
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

export function main() {
  const unlabelled = createOmega();
  const labelled = createOmega({
    approveTool: () => ({ approved: false }),
    controller: {
      organProfileId: "support-desk/v3", // (1)
      budgetMode: "per-run-cap",
      approvalMode: "human-review" // (2)
    }
  });
  const refusals = [
    attempt(() => createOmega({ controller: { organProfileId: " support-desk " } })), // (3)
    attempt(() => createOmega({ controller: { approvalMode: "human-review" } })) // (4)
  ];
  return {
    unlabelled: unlabelled.controller.receipt.identity,
    labelled: labelled.controller.receipt.identity,
    refusals
  };
}

export function statedRuntime() {
  const stated = createOmega().controller.receipt.identity.resolvedRuntime; // (1)
  const matching = createOmega({ controller: { resolvedRuntime: stated } }).controller;
  const kept = matching.receipt.identity.resolvedRuntime;
  try {
    createOmega({
      approvalRiskThreshold: "medium", // (2)
      controller: { resolvedRuntime: stated }
    });
    return { stated, kept };
  } catch (error) {
    return { stated, kept, drifted: error };
  }
}

if (process.argv[1] === import.meta.filename) main();
