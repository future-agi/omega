// DefineWorkflowOptions: `protocol` (or `communicationProfile`) records a team communication
// profile in the workflow's metadata. The runner does not read it; createFrameworkBundle turns it
// into workflow eval judges.
import { defineWorkflow, inputStep, outputStep } from "@omega/core";

export async function main() {
  const reviewed = defineWorkflow({
    name: "Reviewed handoff",
    protocol: "handoff-review", // (1)
    communicationProfile: "compact", // (2)
    metadata: { team: "support" },
    steps: [inputStep(), outputStep()]
  });
  const plain = defineWorkflow({ name: "Plain", steps: [inputStep(), outputStep()] });
  return { reviewed, plain };
}

if (process.argv[1] === import.meta.filename) await main();
