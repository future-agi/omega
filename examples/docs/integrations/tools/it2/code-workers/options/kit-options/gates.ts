// The admission kit in code: the seven gates `omega delegated-work code-worker-admit` scores,
// computed from a manifest and the evidence you attach. A fixed generatedAt makes ids repeatable.
import { createOmegaCodeWorkerAdapterKitResult } from "@omega/code-worker-adapter";
import type { CreateOmegaCodeWorkerAdapterKitResultOptions } from "@omega/code-worker-adapter";

const manifestInput = {
  name: "Typo fixer",
  command: "/bin/sh",
  args: ["worker.sh", "--token=tok-123"],
  createdAt: "2026-09-01T00:00:00.000Z"
};

const admitted = {
  delegatedWorkRecordIds: ["dw-trial-1"], // (1)
  workerPoolRecordId: "pool-1",
  workerPoolStatus: "ready",
  workerPoolEvalRecordId: "pool-eval-1",
  workerPoolEvalStatus: "passed"
};

export const CASES: Record<string, Partial<CreateOmegaCodeWorkerAdapterKitResultOptions>> = {
  "no evidence yet": {},
  "no evidence, allowPendingEvidence": { allowPendingEvidence: true }, // (2)
  "trial evidence attached": { evidence: admitted },
  "pool eval did not pass": { evidence: { ...admitted, workerPoolEvalStatus: "failed" } },
  "transcripts not kept": { evidence: admitted, lanePolicy: { transcriptPolicy: "none" } }, // (3)
  "a secret in the manifest": { evidence: admitted, redactionSecrets: ["tok-123"] } // (4)
};

export async function main() {
  const lines: string[] = [];
  for (const [label, options] of Object.entries(CASES)) {
    const kit = createOmegaCodeWorkerAdapterKitResult({
      manifestInput,
      generatedAt: "2026-09-01T00:00:00.000Z",
      ...options
    });
    const open = kit.gates.filter((gate) => gate.status !== "passed");
    const detail = open.map((gate) => `${gate.id}=${gate.status}`).join(", ") || "all gates passed";
    lines.push(`${label}: ${kit.status}, ready=${kit.ready} (${detail})`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
