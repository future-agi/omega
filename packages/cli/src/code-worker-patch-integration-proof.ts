import { type JsonObject, type JsonValue, type OmegaDelegatedWorkArtifactRecord } from "@omega/core";

export interface CodeWorkerPatchIntegrationProof {
  readonly required: boolean;
  readonly lifecycleRequired: boolean;
  readonly status: "not_required" | "passed" | "needs_review" | "blocked";
  readonly passed: boolean;
  readonly patchCaptures: number;
  readonly capturedPatchRecordRefs: readonly string[];
  readonly patchPolicyEvals: number;
  readonly patchPolicyRecordRefs: readonly string[];
  readonly patchPolicyPassed: boolean;
  readonly codeReviewReceipts: number;
  readonly codeReviewRecordRefs: readonly string[];
  readonly reviewApproved: boolean;
  readonly mergeReceipts: number;
  readonly mergeRecordRefs: readonly string[];
  readonly mergeAcceptedPatch: boolean;
  readonly restCycleConsolidations: number;
  readonly restCycleReady: boolean;
  readonly patchReleaseGates: number;
  readonly patchReleaseGateConsolidated: boolean;
  readonly restCycleRecordRefs: readonly string[];
  readonly patchReleaseGateRecordRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly blockers: readonly string[];
}

export function createCodeWorkerPatchIntegrationProofFromRecords(input: {
  readonly required: boolean;
  readonly requireLifecycle: boolean;
  readonly directPatchRecords?: readonly OmegaDelegatedWorkArtifactRecord[];
  readonly patchRecords: readonly OmegaDelegatedWorkArtifactRecord[];
  readonly patchPolicyRecords: readonly OmegaDelegatedWorkArtifactRecord[];
  readonly reviewRecords: readonly OmegaDelegatedWorkArtifactRecord[];
  readonly mergeRecords: readonly OmegaDelegatedWorkArtifactRecord[];
  readonly restRecords: readonly OmegaDelegatedWorkArtifactRecord[];
  readonly patchReleaseGateRecords: readonly OmegaDelegatedWorkArtifactRecord[];
}): CodeWorkerPatchIntegrationProof {
  const allPatchRecords = dedupeDelegatedWorkRecords([
    ...(input.directPatchRecords ?? []),
    ...input.patchRecords
  ]).filter((record) => record.status === "captured");
  const patchRefs = uniqueText(allPatchRecords.map(delegatedWorkRecordRef));
  const patchRecordIds = uniqueText(allPatchRecords.map((record) => record.id));
  const policyRecords = dedupeDelegatedWorkRecords(input.patchPolicyRecords);
  const reviews = dedupeDelegatedWorkRecords(input.reviewRecords);
  const merges = dedupeDelegatedWorkRecords(input.mergeRecords);
  const restCycles = dedupeDelegatedWorkRecords(input.restRecords);
  const patchReleaseGates = dedupeDelegatedWorkRecords(input.patchReleaseGateRecords);
  const passedPolicyRecords = policyRecords.filter((record) =>
    record.status === "passed" && patchRefs.some((patchRef) => patchPolicyEvalMatchesPatch(record, patchRef))
  );
  const approvedReviewRecords = reviews.filter((record) =>
    record.status === "approved" && recordStringArray(record.artifact, "patchRefs").some((ref) => patchRefs.includes(ref))
  );
  const acceptedMergeRecords = merges.filter((record) =>
    (record.status === "merged" || record.status === "partially_merged") &&
    recordStringArray(record.artifact, "acceptedPatchRefs").some((ref) => patchRefs.includes(ref))
  );
  const missingPolicyRefs = patchRefs.filter((patchRef) =>
    !passedPolicyRecords.some((record) => patchPolicyEvalMatchesPatch(record, patchRef))
  );
  const approvedReview = approvedReviewRecords.length > 0;
  const acceptedMerge = acceptedMergeRecords.length > 0;
  const acceptedMergeReceiptIds = uniqueText(acceptedMergeRecords
    .flatMap((record) => jsonStringField(record.artifact, "receiptId")));
  const readyRestCycles = restCycles.filter((record) =>
    record.status === "ready" && restCycleMatchesPatchLifecycle(record, {
      patchRefs,
      acceptedMergeReceiptIds
    })
  );
  const consolidatedPatchReleaseGates = patchReleaseGates.filter((record) =>
    record.status === "consolidated" && patchReleaseGateMatchesPatchRecord(record, {
      patchRecordIds,
      patchRefs
    })
  );
  const blockers = uniqueText([
    ...(patchRefs.length > 0 ? [] : ["No captured worker patch record found for the latest code-worker evidence."]),
    ...(patchRefs.length > 0 && missingPolicyRefs.length > 0 ? [`Patch policy eval is missing or not passed for ${missingPolicyRefs.length} captured patch${missingPolicyRefs.length === 1 ? "" : "es"}.`] : []),
    ...(patchRefs.length > 0 && !approvedReview ? ["No approved code review receipt covers the captured patch."] : []),
    ...(patchRefs.length > 0 && !acceptedMerge ? ["No merge reconciliation receipt accepts the captured patch."] : []),
    ...(patchRefs.length > 0 && input.requireLifecycle && readyRestCycles.length === 0 ? ["No ready rest-cycle consolidation receipt closes the captured patch."] : []),
    ...(patchRefs.length > 0 && input.requireLifecycle && consolidatedPatchReleaseGates.length === 0 ? ["No consolidated code-worker patch release gate covers the captured patch."] : [])
  ]);
  const passed = blockers.length === 0;
  const status = patchRefs.length === 0 && !input.required
    ? "not_required"
    : passed
      ? "passed"
      : input.required
        ? "blocked"
        : "needs_review";
  return {
    required: input.required,
    lifecycleRequired: input.requireLifecycle,
    status,
    passed: !input.required || passed,
    patchCaptures: allPatchRecords.length,
    capturedPatchRecordRefs: patchRefs,
    patchPolicyEvals: policyRecords.length,
    patchPolicyRecordRefs: passedPolicyRecords.map(delegatedWorkRecordRef),
    patchPolicyPassed: patchRefs.length > 0 && missingPolicyRefs.length === 0,
    codeReviewReceipts: reviews.length,
    codeReviewRecordRefs: approvedReviewRecords.map(delegatedWorkRecordRef),
    reviewApproved: approvedReview,
    mergeReceipts: merges.length,
    mergeRecordRefs: acceptedMergeRecords.map(delegatedWorkRecordRef),
    mergeAcceptedPatch: acceptedMerge,
    restCycleConsolidations: restCycles.length,
    restCycleReady: readyRestCycles.length > 0,
    patchReleaseGates: patchReleaseGates.length,
    patchReleaseGateConsolidated: consolidatedPatchReleaseGates.length > 0,
    restCycleRecordRefs: readyRestCycles.map(delegatedWorkRecordRef),
    patchReleaseGateRecordRefs: consolidatedPatchReleaseGates.map(delegatedWorkRecordRef),
    evidenceRefs: uniqueText([
      ...patchRefs,
      ...policyRecords.map(delegatedWorkRecordRef),
      ...reviews.map(delegatedWorkRecordRef),
      ...merges.map(delegatedWorkRecordRef),
      ...readyRestCycles.map(delegatedWorkRecordRef),
      ...consolidatedPatchReleaseGates.map(delegatedWorkRecordRef)
    ]),
    blockers
  };
}

export function codeWorkerPatchIntegrationProofToJson(proof: CodeWorkerPatchIntegrationProof): JsonObject {
  return cleanJsonObject({
    required: proof.required,
    lifecycleRequired: proof.lifecycleRequired,
    status: proof.status,
    passed: proof.passed,
    patchCaptures: proof.patchCaptures,
    capturedPatchRecordRefs: [...proof.capturedPatchRecordRefs],
    patchPolicyEvals: proof.patchPolicyEvals,
    patchPolicyRecordRefs: [...proof.patchPolicyRecordRefs],
    patchPolicyPassed: proof.patchPolicyPassed,
    codeReviewReceipts: proof.codeReviewReceipts,
    codeReviewRecordRefs: [...proof.codeReviewRecordRefs],
    reviewApproved: proof.reviewApproved,
    mergeReceipts: proof.mergeReceipts,
    mergeRecordRefs: [...proof.mergeRecordRefs],
    mergeAcceptedPatch: proof.mergeAcceptedPatch,
    restCycleConsolidations: proof.restCycleConsolidations,
    restCycleReady: proof.restCycleReady,
    patchReleaseGates: proof.patchReleaseGates,
    patchReleaseGateConsolidated: proof.patchReleaseGateConsolidated,
    restCycleRecordRefs: [...proof.restCycleRecordRefs],
    patchReleaseGateRecordRefs: [...proof.patchReleaseGateRecordRefs],
    evidenceRefs: [...proof.evidenceRefs],
    blockers: [...proof.blockers]
  });
}

export function dedupeDelegatedWorkRecords(records: readonly OmegaDelegatedWorkArtifactRecord[]): OmegaDelegatedWorkArtifactRecord[] {
  const byId = new Map<string, OmegaDelegatedWorkArtifactRecord>();
  for (const record of records) {
    byId.set(record.id, record);
  }
  return [...byId.values()].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export function delegatedWorkRecordRef(record: OmegaDelegatedWorkArtifactRecord): string {
  return `omega://delegated-work-artifact-records/${record.id}`;
}

export function delegatedWorkRecordIdFromRef(ref: string): string[] {
  const match = ref.match(/^omega:\/\/delegated-work-artifact-records\/([^/?#]+)$/);
  return match?.[1] !== undefined ? [decodeURIComponent(match[1])] : [];
}

export function patchPolicyEvalMatchesPatch(record: OmegaDelegatedWorkArtifactRecord, patchRef: string): boolean {
  const metadata = recordMetadataObject(record.artifact);
  return jsonStringField(metadata, "patchRecordId")[0] === delegatedWorkRecordIdFromRef(patchRef)[0]
    || recordStringArray(record.artifact, "evidenceRefs").includes(patchRef);
}

export function restCycleMatchesPatchLifecycle(
  record: OmegaDelegatedWorkArtifactRecord,
  input: {
    readonly patchRefs: readonly string[];
    readonly acceptedMergeReceiptIds: readonly string[];
  }
): boolean {
  if (input.patchRefs.length === 0) {
    return false;
  }
  const mergeReceiptIds = recordStringArray(record.artifact, "mergeReceiptIds");
  if (mergeReceiptIds.some((receiptId) => input.acceptedMergeReceiptIds.includes(receiptId))) {
    return true;
  }
  return [
    ...recordStringArray(record.artifact, "learningArtifactRefs"),
    ...recordStringArray(record.artifact, "contextPackRefs"),
    ...recordStringArray(record.artifact, "evidenceRefs")
  ].some((ref) => input.patchRefs.includes(ref));
}

export function patchReleaseGateMatchesPatchRecord(
  record: OmegaDelegatedWorkArtifactRecord,
  input: {
    readonly patchRecordIds: readonly string[];
    readonly patchRefs: readonly string[];
  }
): boolean {
  if (input.patchRecordIds.length === 0) {
    return false;
  }
  const metadata = recordMetadataObject(record.artifact);
  const metadataPatchRecordId = jsonStringField(metadata, "patchRecordId")[0];
  const metadataPatchRecordRef = jsonStringField(metadata, "patchRecordRef")[0];
  return (
    metadataPatchRecordId !== undefined && input.patchRecordIds.includes(metadataPatchRecordId)
  ) || (
    metadataPatchRecordRef !== undefined && input.patchRefs.includes(metadataPatchRecordRef)
  ) || recordStringArray(record.artifact, "evidenceRefs").some((ref) => input.patchRefs.includes(ref));
}

export function recordMetadataObject(value: unknown): JsonObject | undefined {
  return isJsonObject(value) && isJsonObject(value.metadata) ? value.metadata : undefined;
}

export function jsonString(value: unknown, key: string): string | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  const item = value[key];
  return typeof item === "string" && item.trim() !== "" ? item : undefined;
}

export function jsonStringField(value: unknown, key: string): string[] {
  return isJsonObject(value) && typeof value[key] === "string" && value[key].trim() !== "" ? [value[key]] : [];
}

export function recordStringArray(value: unknown, key: string): string[] {
  return isJsonObject(value) && Array.isArray(value[key])
    ? value[key].filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) {
      continue;
    }
    output[key] = raw as JsonValue;
  }
  return output as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
