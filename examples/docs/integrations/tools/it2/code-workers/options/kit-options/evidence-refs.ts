// How the kit records evidence: record ids become omega:// references, refs you already have are
// kept, and a manifest you built earlier can be passed instead of manifestInput.
import {
  createOmegaCodeWorkerAdapterKitResult,
  createOmegaCodeWorkerAdapterManifest
} from "@omega/code-worker-adapter";

export async function main() {
  const manifest = createOmegaCodeWorkerAdapterManifest({ command: "my-coding-cli" });
  const kit = createOmegaCodeWorkerAdapterKitResult({
    kitId: "typo-fixer-admission", // (1)
    manifest, // (2)
    evidence: {
      adapterRecordId: "adapter-7", // (3)
      delegatedWorkRecordIds: ["dw-1"],
      delegatedWorkRecordRefs: ["omega://delegated-work-artifact-records/dw-0"],
      workerPoolRecordId: "pool-1",
      workerPoolEvalRecordRef: "https://ci.example.com/evals/42", // (4)
      proofRefs: ["https://ci.example.com/runs/42"],
      releaseEvidenceRefs: ["release-notes.md"],
      metadata: { reviewer: "platform" }
    },
    forbiddenSubstrings: ["INTERNAL-ONLY"], // (5)
    metadata: { ticket: "OPS-12" }
  });

  const { evidence } = kit;
  const lines = [
    `kit: ${kit.kitId}, status ${kit.status}`,
    `adapter record: ${evidence.adapterRecordRef}`,
    `work records: ${evidence.delegatedWorkRecordRefs.join(", ")}`,
    `pool receipt: ${evidence.workerPoolRecordRef}`,
    `pool eval: ${evidence.workerPoolEvalRecordRef}`,
    `proof: ${evidence.proofRefs.join(", ")}; release: ${evidence.releaseEvidenceRefs.join(", ")}`
  ];
  for (const line of lines) console.log(line);
  return { kit, lines };
}

if (process.argv[1] === import.meta.filename) await main();
