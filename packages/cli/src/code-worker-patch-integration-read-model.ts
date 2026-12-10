import type {
  OmegaDelegatedWorkArtifactStore,
  OmegaInteractiveWorkerSession
} from "@omega/core";
import {
  codeWorkerReadModelRecordsByIds,
  codeWorkerReadModelRecordsForSessionIds
} from "./code-worker-continuity-read-model.js";
import {
  createCodeWorkerPatchIntegrationProofFromRecords,
  delegatedWorkRecordIdFromRef,
  jsonStringField,
  type CodeWorkerPatchIntegrationProof
} from "./code-worker-patch-integration-proof.js";
import type { CodeWorkerServerAuth } from "./code-worker-server-access.js";

export async function loadCodeWorkerPatchIntegrationProof(input: {
  readonly store?: OmegaDelegatedWorkArtifactStore | undefined;
  readonly storePath?: string | undefined;
  readonly serverUrl?: string | undefined;
  readonly auth?: CodeWorkerServerAuth | undefined;
  readonly sessionId: string;
  readonly latestSession?: OmegaInteractiveWorkerSession | undefined;
  readonly required: boolean;
  readonly requireLifecycle: boolean;
}): Promise<CodeWorkerPatchIntegrationProof> {
  const directRecordRefs = uniqueText([
    ...(input.latestSession?.evidenceRefs ?? []),
    ...(input.latestSession?.artifactRefs ?? [])
  ].filter((ref) => ref.includes("delegated-work-artifact-records/")));
  const directRecordIds = uniqueText(directRecordRefs.flatMap(delegatedWorkRecordIdFromRef));
  const directRecords = await codeWorkerReadModelRecordsByIds({ ...input, recordIds: directRecordIds });
  const directPatchRecords = directRecords.filter((record) => record.kind === "worker_patch_capture");
  const candidateSessionIds = uniqueText([
    input.sessionId,
    ...directPatchRecords.flatMap((record) => jsonStringField(record.artifact, "sessionId")),
    ...directRecords.flatMap((record) => record.sessionId !== undefined ? [record.sessionId] : [])
  ]);
  const [patchRecords, patchPolicyRecords, reviewRecords, mergeRecords, restRecords, patchReleaseGateRecords] = await Promise.all([
    codeWorkerReadModelRecordsForSessionIds({ ...input, sessionIds: candidateSessionIds, kind: "worker_patch_capture" }),
    codeWorkerReadModelRecordsForSessionIds({ ...input, sessionIds: candidateSessionIds, kind: "worker_patch_policy_eval" }),
    codeWorkerReadModelRecordsForSessionIds({ ...input, sessionIds: candidateSessionIds, kind: "code_review_receipt" }),
    codeWorkerReadModelRecordsForSessionIds({ ...input, sessionIds: candidateSessionIds, kind: "merge_reconciliation_receipt" }),
    codeWorkerReadModelRecordsForSessionIds({ ...input, sessionIds: candidateSessionIds, kind: "rest_cycle_consolidation" }),
    codeWorkerReadModelRecordsForSessionIds({ ...input, sessionIds: candidateSessionIds, kind: "code_worker_patch_release_gate" })
  ]);
  return createCodeWorkerPatchIntegrationProofFromRecords({
    required: input.required,
    requireLifecycle: input.requireLifecycle,
    directPatchRecords,
    patchRecords,
    patchPolicyRecords,
    reviewRecords,
    mergeRecords,
    restRecords,
    patchReleaseGateRecords
  });
}

function uniqueText(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    output.push(trimmed);
  }
  return output;
}
