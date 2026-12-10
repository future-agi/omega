// The lane policy: what a lane running this worker must produce. By default it copies the
// manifest's evidence contract; each field overrides one part, and requiredEvidence only adds.
import {
  createOmegaCodeWorkerAdapterManifest,
  createOmegaCodeWorkerLanePolicy
} from "@omega/code-worker-adapter";

export async function main() {
  const manifest = createOmegaCodeWorkerAdapterManifest({
    command: "my-coding-cli",
    evidenceContract: { restCycleRequired: false } // (1)
  });
  const inherited = createOmegaCodeWorkerLanePolicy(manifest);
  const tightened = createOmegaCodeWorkerLanePolicy(manifest, {
    restCycleRequired: true, // (2)
    releaseGate: "manual",
    transcriptPolicy: "adapter_managed_ref",
    requiredEvidence: ["omega-worker-patch-capture/v0"], // (3)
    maxConcurrentLanes: 2,
    metadata: { owner: "platform" }
  });

  const lines: string[] = [];
  for (const [label, policy] of Object.entries({ inherited, tightened })) {
    lines.push(
      `${label}: delivery ${policy.taskDelivery}, transcripts ${policy.transcriptPolicy}, ` +
        `gate ${policy.releaseGate}`,
      `  review/merge/rest: ${policy.reviewRequired}/${policy.mergeRequired}/` +
        `${policy.restCycleRequired}, lanes: ${policy.maxConcurrentLanes ?? "unset"}, ` +
        `evidence: ${policy.requiredEvidence.length}`
    );
  }
  for (const line of lines) console.log(line);
  return { inherited, tightened, lines };
}

if (process.argv[1] === import.meta.filename) await main();
