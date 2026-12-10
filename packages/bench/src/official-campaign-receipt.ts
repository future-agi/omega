import { createHash } from "node:crypto";
import path from "node:path";
import {
  assertTerminalBenchOfficialRunExecutionReceiptMatches,
  parseTerminalBenchOfficialRunExecutionReceiptArtifact
} from "./official-run-receipt.js";
import type {
  TerminalBenchOfficialRunEvidence,
  TerminalBenchOfficialRunExecutionReceipt
} from "./types.js";
import {
  TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES,
  expandTerminalBenchOfficialCampaignTrial
} from "./official-campaign-plan.js";
import type {
  TerminalBenchOfficialCampaignExactParityProof,
  TerminalBenchOfficialCampaignExpandedTrial,
  TerminalBenchOfficialCampaignPlan,
  TerminalBenchOfficialCampaignScaleStage
} from "./official-campaign-plan.js";
import type {
  TerminalBenchOfficialCampaignRunSummary,
  TerminalBenchOfficialCampaignState
} from "./official-campaign-runner.js";

export const OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_TRIAL_RECEIPT_PROTOCOL =
  "omega-terminal-bench-official-campaign-trial-receipt/v1" as const;
export const OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_RECEIPT_PROTOCOL =
  "omega-terminal-bench-official-campaign-receipt/v1" as const;

const OMEGA_ALPHA_PARITY_RECEIPT_V4 = "omega-alpha-parity-receipt/v4" as const;
const OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_V1 =
  "omega-alpha-parity-official-grader-handoff/v1" as const;
const HARBOR_CONTAINER_ID = /^[0-9a-f]{64}$/;

export type TerminalBenchOfficialCampaignExecutionMode = "official" | "integration-test";

export interface TerminalBenchOfficialCampaignTrialReceipt {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_TRIAL_RECEIPT_PROTOCOL;
  readonly id: string;
  readonly createdAt: string;
  readonly campaignId: string;
  readonly planId: string;
  readonly trialId: string;
  readonly ordinal: number;
  readonly taskId: string;
  readonly repetition: number;
  readonly manifestId: string;
  readonly expectedRunDir: string;
  readonly executionMode: TerminalBenchOfficialCampaignExecutionMode;
  readonly officialRunReceipt: TerminalBenchOfficialRunExecutionReceipt;
  readonly grade: {
    readonly evidenceId: string;
    readonly evidencePath: string;
    readonly trialName: string;
    readonly isResolved: boolean;
    readonly failureMode: string;
    readonly agentParityFingerprint: string;
  };
  readonly integrity: {
    readonly officialHarness: true;
    readonly officialGradePresent: true;
    readonly strictAgentParity: true;
    readonly singleTrial: true;
    readonly dryRun: false;
    readonly integrationTest: boolean;
  };
}

export interface TerminalBenchOfficialCampaignTrialExecutionResult {
  readonly receipt: TerminalBenchOfficialRunExecutionReceipt;
  readonly evidence: TerminalBenchOfficialRunEvidence;
}

/**
 * Aggregate evidence for a completed official stage. It is intentionally not
 * emitted for dry-runs, integration tests, failed executions, or ungraded jobs.
 */
export interface TerminalBenchOfficialCampaignReceipt {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_RECEIPT_PROTOCOL;
  readonly id: string;
  readonly createdAt: string;
  readonly campaignId: string;
  readonly planId: string;
  readonly scaleStage?: TerminalBenchOfficialCampaignScaleStage;
  readonly previousCampaignReceiptId?: string;
  readonly exactParityProofId?: string;
  readonly agentParityFingerprint: string;
  readonly executionMode: "official";
  readonly trialReceiptIds: readonly string[];
  readonly summary: {
    readonly plannedTrials: number;
    readonly completedOfficialGraderTrials: number;
    readonly resolvedOfficialGraderTrials: number;
    readonly unresolvedOfficialGraderTrials: number;
    readonly failedTrials: number;
    readonly remainingTrials: number;
  };
  readonly integrity: {
    readonly officialHarness: true;
    readonly officialGradesOnly: true;
    readonly strictAgentParity: true;
    readonly exactParityProof: boolean;
    readonly campaignComplete: true;
    readonly dryRun: false;
    readonly integrationTest: false;
    readonly tokenTurnCostCapsPresent: false;
  };
}

export function createTerminalBenchOfficialCampaignTrialReceipt(input: {
  readonly plan: TerminalBenchOfficialCampaignPlan;
  readonly trial: TerminalBenchOfficialCampaignExpandedTrial;
  readonly executionMode: TerminalBenchOfficialCampaignExecutionMode;
  readonly result: TerminalBenchOfficialCampaignTrialExecutionResult;
  readonly now?: string;
}): TerminalBenchOfficialCampaignTrialReceipt {
  const receipt = parseTerminalBenchOfficialRunExecutionReceiptArtifact(
    input.result.receipt,
    `campaign trial ${input.trial.id}`
  );
  assertOfficialCampaignExecutionReceipt(input.trial, receipt);
  const grade = officialGradeProjection(input.plan, input.trial, receipt, input.result.evidence);
  const shape = {
    protocol: OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_TRIAL_RECEIPT_PROTOCOL,
    createdAt: input.now ?? new Date().toISOString(),
    campaignId: input.plan.campaignId,
    planId: input.plan.id,
    trialId: input.trial.id,
    ordinal: input.trial.ordinal,
    taskId: input.trial.taskId,
    repetition: input.trial.repetition,
    manifestId: input.trial.manifest.id,
    expectedRunDir: input.trial.expectedRunDir,
    executionMode: input.executionMode,
    officialRunReceipt: receipt,
    grade,
    integrity: {
      officialHarness: true as const,
      officialGradePresent: true as const,
      strictAgentParity: true as const,
      singleTrial: true as const,
      dryRun: false as const,
      integrationTest: input.executionMode === "integration-test"
    }
  };
  return {
    ...shape,
    id: `tb_official_campaign_trial_receipt_${stableFingerprint(shape).slice(0, 16)}`
  };
}

export function createTerminalBenchOfficialCampaignReceipt(input: {
  readonly plan: TerminalBenchOfficialCampaignPlan;
  readonly state: TerminalBenchOfficialCampaignState;
  readonly summary: TerminalBenchOfficialCampaignRunSummary;
  readonly now?: string;
}): TerminalBenchOfficialCampaignReceipt {
  if (input.state.executionMode !== "official" || input.summary.mode !== "official") {
    throw new Error("Campaign aggregate receipts can only represent real official executions.");
  }
  if (
    input.state.campaignId !== input.plan.campaignId ||
    input.state.planId !== input.plan.id ||
    input.state.trials.length !== input.plan.trials.length
  ) {
    throw new Error("Campaign aggregate receipt state does not match the pinned plan.");
  }
  const records = new Map(input.state.trials.map((record) => [record.trialId, record]));
  const trialReceiptIds: string[] = [];
  const fingerprints = new Set<string>();
  for (const trialPlan of input.plan.trials) {
    const record = records.get(trialPlan.id);
    if (record?.status !== "completed" || record.receipt === undefined) {
      throw new Error(`Campaign aggregate receipt requires a completed grader-backed trial: ${trialPlan.id}`);
    }
    const trial = expandTerminalBenchOfficialCampaignTrial(input.plan, trialPlan);
    assertTerminalBenchOfficialCampaignTrialReceiptMatches(record.receipt, {
      plan: input.plan,
      trial,
      executionMode: "official"
    });
    trialReceiptIds.push(record.receipt.id);
    fingerprints.add(record.receipt.grade.agentParityFingerprint);
  }
  if (new Set(trialReceiptIds).size !== trialReceiptIds.length || fingerprints.size !== 1) {
    throw new Error("Campaign aggregate receipt requires one matching exact parity receipt per trial.");
  }
  const agentParityFingerprint = [...fingerprints][0]!;
  if (
    input.plan.expectedAgentParityFingerprint !== undefined &&
    input.plan.expectedAgentParityFingerprint !== agentParityFingerprint
  ) {
    throw new Error("Campaign aggregate receipt parity fingerprint differs from the pinned plan.");
  }
  if (
    input.state.agentParityFingerprint !== undefined &&
    input.state.agentParityFingerprint !== agentParityFingerprint
  ) {
    throw new Error("Campaign aggregate receipt parity fingerprint differs from stored campaign state.");
  }
  assertAggregateSummary(input.plan, input.summary);
  const shape = {
    protocol: OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_RECEIPT_PROTOCOL,
    createdAt: input.now ?? new Date().toISOString(),
    campaignId: input.plan.campaignId,
    planId: input.plan.id,
    ...(input.plan.scaleStage !== undefined ? { scaleStage: input.plan.scaleStage } : {}),
    ...(input.plan.previousCampaignReceiptId !== undefined
      ? { previousCampaignReceiptId: input.plan.previousCampaignReceiptId }
      : {}),
    ...(input.plan.exactParityProofId !== undefined ? { exactParityProofId: input.plan.exactParityProofId } : {}),
    agentParityFingerprint,
    executionMode: "official" as const,
    trialReceiptIds,
    summary: {
      plannedTrials: input.summary.plannedTrials,
      completedOfficialGraderTrials: input.summary.completedOfficialGraderTrials,
      resolvedOfficialGraderTrials: input.summary.resolvedOfficialGraderTrials,
      unresolvedOfficialGraderTrials: input.summary.unresolvedOfficialGraderTrials,
      failedTrials: input.summary.failedTrials,
      remainingTrials: input.summary.remainingTrials
    },
    integrity: {
      officialHarness: true as const,
      officialGradesOnly: true as const,
      strictAgentParity: true as const,
      exactParityProof: input.plan.exactParityProofId !== undefined,
      campaignComplete: true as const,
      dryRun: false as const,
      integrationTest: false as const,
      tokenTurnCostCapsPresent: false as const
    }
  };
  return {
    ...shape,
    id: `tb_official_campaign_receipt_${stableFingerprint(shape).slice(0, 16)}`
  };
}

export function parseTerminalBenchOfficialCampaignReceipt(
  raw: unknown,
  label = "Terminal-Bench official campaign receipt"
): TerminalBenchOfficialCampaignReceipt {
  if (
    !isRecord(raw) ||
    raw.protocol !== OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_RECEIPT_PROTOCOL ||
    !nonEmptyString(raw.id) ||
    !nonEmptyString(raw.createdAt) ||
    !nonEmptyString(raw.campaignId) ||
    !nonEmptyString(raw.planId) ||
    !sha256(raw.agentParityFingerprint) ||
    raw.executionMode !== "official" ||
    !Array.isArray(raw.trialReceiptIds) ||
    raw.trialReceiptIds.length === 0 ||
    !raw.trialReceiptIds.every(nonEmptyString) ||
    new Set(raw.trialReceiptIds).size !== raw.trialReceiptIds.length ||
    !isRecord(raw.summary) ||
    !isAggregateSummary(raw.summary) ||
    !isRecord(raw.integrity) ||
    raw.integrity.officialHarness !== true ||
    raw.integrity.officialGradesOnly !== true ||
    raw.integrity.strictAgentParity !== true ||
    typeof raw.integrity.exactParityProof !== "boolean" ||
    raw.integrity.campaignComplete !== true ||
    raw.integrity.dryRun !== false ||
    raw.integrity.integrationTest !== false ||
    raw.integrity.tokenTurnCostCapsPresent !== false ||
    (raw.scaleStage !== undefined && !isScaleStage(raw.scaleStage)) ||
    (raw.previousCampaignReceiptId !== undefined && !nonEmptyString(raw.previousCampaignReceiptId)) ||
    (raw.exactParityProofId !== undefined && !nonEmptyString(raw.exactParityProofId))
  ) {
    throw new Error(`Official campaign receipt is malformed: ${label}`);
  }
  if (
    raw.scaleStage !== undefined && (
      raw.summary.plannedTrials !== raw.scaleStage ||
      raw.exactParityProofId === undefined ||
      raw.integrity.exactParityProof !== true ||
      (raw.scaleStage === 1 && raw.previousCampaignReceiptId !== undefined) ||
      (raw.scaleStage !== 1 && raw.previousCampaignReceiptId === undefined)
    )
  ) {
    throw new Error(`Official campaign scale receipt has invalid lineage: ${label}`);
  }
  const receipt = raw as unknown as TerminalBenchOfficialCampaignReceipt;
  const { id: _id, ...shape } = receipt;
  const expectedId = `tb_official_campaign_receipt_${stableFingerprint(shape).slice(0, 16)}`;
  if (receipt.id !== expectedId) {
    throw new Error(`Official campaign receipt fingerprint mismatch: ${label}`);
  }
  return receipt;
}

/**
 * Promotion is deliberately stricter than completion: a larger real campaign
 * requires every predecessor trial to have a resolved official grade, exact
 * proof identity, and no execution failures.
 */
export function assertTerminalBenchOfficialCampaignPromotionReceipt(input: {
  readonly receipt: TerminalBenchOfficialCampaignReceipt;
  readonly expectedStage: TerminalBenchOfficialCampaignScaleStage;
  readonly exactParityProof: TerminalBenchOfficialCampaignExactParityProof;
}): void {
  const receipt = parseTerminalBenchOfficialCampaignReceipt(input.receipt);
  const summary = receipt.summary;
  if (
    receipt.scaleStage !== input.expectedStage ||
    receipt.exactParityProofId !== input.exactParityProof.id ||
    receipt.agentParityFingerprint !== input.exactParityProof.sharedFingerprint ||
    receipt.integrity.exactParityProof !== true ||
    receipt.trialReceiptIds.length !== input.expectedStage ||
    summary.plannedTrials !== input.expectedStage ||
    summary.completedOfficialGraderTrials !== input.expectedStage ||
    summary.resolvedOfficialGraderTrials !== input.expectedStage ||
    summary.unresolvedOfficialGraderTrials !== 0 ||
    summary.failedTrials !== 0 ||
    summary.remainingTrials !== 0
  ) {
    throw new Error(`Official campaign stage ${input.expectedStage} is not eligible to promote.`);
  }
}

export function parseTerminalBenchOfficialCampaignTrialReceipt(
  raw: unknown,
  label = "Terminal-Bench official campaign trial receipt"
): TerminalBenchOfficialCampaignTrialReceipt {
  if (!isRecord(raw)) {
    throw new Error(`Official campaign trial receipt must be an object: ${label}`);
  }
  if (
    raw.protocol !== OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_TRIAL_RECEIPT_PROTOCOL ||
    !nonEmptyString(raw.id) ||
    !nonEmptyString(raw.createdAt) ||
    !nonEmptyString(raw.campaignId) ||
    !nonEmptyString(raw.planId) ||
    !nonEmptyString(raw.trialId) ||
    !nonEmptyString(raw.taskId) ||
    !nonEmptyString(raw.manifestId) ||
    !nonEmptyString(raw.expectedRunDir) ||
    !Number.isInteger(raw.ordinal) ||
    Number(raw.ordinal) < 0 ||
    !Number.isInteger(raw.repetition) ||
    Number(raw.repetition) < 0 ||
    (raw.executionMode !== "official" && raw.executionMode !== "integration-test") ||
    !isRecord(raw.grade) ||
    !nonEmptyString(raw.grade.evidenceId) ||
    !nonEmptyString(raw.grade.evidencePath) ||
    !nonEmptyString(raw.grade.trialName) ||
    typeof raw.grade.isResolved !== "boolean" ||
    typeof raw.grade.failureMode !== "string" ||
    !sha256(raw.grade.agentParityFingerprint) ||
    !isRecord(raw.integrity) ||
    raw.integrity.officialHarness !== true ||
    raw.integrity.officialGradePresent !== true ||
    raw.integrity.strictAgentParity !== true ||
    raw.integrity.singleTrial !== true ||
    raw.integrity.dryRun !== false ||
    typeof raw.integrity.integrationTest !== "boolean" ||
    raw.integrity.integrationTest !== (raw.executionMode === "integration-test")
  ) {
    throw new Error(`Official campaign trial receipt is malformed: ${label}`);
  }
  const officialRunReceipt = parseTerminalBenchOfficialRunExecutionReceiptArtifact(
    raw.officialRunReceipt,
    `${label}.officialRunReceipt`
  );
  const receipt = { ...raw, officialRunReceipt } as unknown as TerminalBenchOfficialCampaignTrialReceipt;
  assertStoredReceiptIntegrity(receipt);
  const { id: _id, ...shape } = receipt;
  const expectedId = `tb_official_campaign_trial_receipt_${stableFingerprint(shape).slice(0, 16)}`;
  if (receipt.id !== expectedId) {
    throw new Error(`Official campaign trial receipt fingerprint mismatch: ${label}`);
  }
  return receipt;
}

export function assertTerminalBenchOfficialCampaignTrialReceiptMatches(
  receipt: TerminalBenchOfficialCampaignTrialReceipt,
  input: {
    readonly plan: TerminalBenchOfficialCampaignPlan;
    readonly trial: TerminalBenchOfficialCampaignExpandedTrial;
    readonly executionMode: TerminalBenchOfficialCampaignExecutionMode;
  }
): void {
  const parsed = parseTerminalBenchOfficialCampaignTrialReceipt(receipt, input.trial.id);
  const mismatches: string[] = [];
  if (parsed.campaignId !== input.plan.campaignId) mismatches.push("campaignId");
  if (parsed.planId !== input.plan.id) mismatches.push("planId");
  if (parsed.trialId !== input.trial.id) mismatches.push("trialId");
  if (parsed.ordinal !== input.trial.ordinal) mismatches.push("ordinal");
  if (parsed.taskId !== input.trial.taskId) mismatches.push("taskId");
  if (parsed.repetition !== input.trial.repetition) mismatches.push("repetition");
  if (parsed.manifestId !== input.trial.manifest.id) mismatches.push("manifestId");
  if (path.resolve(parsed.expectedRunDir) !== path.resolve(input.trial.expectedRunDir)) mismatches.push("expectedRunDir");
  if (parsed.executionMode !== input.executionMode) mismatches.push("executionMode");
  if (
    input.plan.expectedAgentParityFingerprint !== undefined &&
    parsed.grade.agentParityFingerprint !== input.plan.expectedAgentParityFingerprint
  ) {
    mismatches.push("agentParityFingerprint");
  }
  if (mismatches.length > 0) {
    throw new Error(`Official campaign trial receipt does not match its plan: ${mismatches.join(", ")}.`);
  }
  assertTerminalBenchOfficialRunExecutionReceiptMatches(parsed.officialRunReceipt, {
    manifest: input.trial.manifest,
    expectedRunDir: input.trial.expectedRunDir
  });
}

function assertOfficialCampaignExecutionReceipt(
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  receipt: TerminalBenchOfficialRunExecutionReceipt
): void {
  assertTerminalBenchOfficialRunExecutionReceiptMatches(receipt, {
    manifest: trial.manifest,
    expectedRunDir: trial.expectedRunDir
  });
  const gradingStatus = receiptGradingStatus(receipt);
  if (
    receipt.status !== "succeeded" ||
    receipt.exitCode !== 0 ||
    receipt.integrity.importAttempted !== true ||
    receipt.integrity.imported !== true ||
    receipt.integrity.datasetPinned !== true ||
    receipt.integrity.agentParity.required !== true ||
    receipt.integrity.agentParity.status !== "passed" ||
    receipt.expectedRunDir === undefined ||
    path.resolve(receipt.expectedRunDir) !== path.resolve(trial.expectedRunDir) ||
    receipt.evidenceId === undefined ||
    receipt.evidencePath === undefined ||
    !["passed", "failed", "timeout_failure"].includes(gradingStatus)
  ) {
    throw new Error(`Campaign trial lacks a completed, imported, strict-parity official run receipt with a grader-backed grade: ${trial.id}`);
  }
}

function officialGradeProjection(
  plan: TerminalBenchOfficialCampaignPlan,
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  receipt: TerminalBenchOfficialRunExecutionReceipt,
  evidence: TerminalBenchOfficialRunEvidence
): TerminalBenchOfficialCampaignTrialReceipt["grade"] {
  if (
    evidence.integrity.officialResultsPresent !== true ||
    evidence.integrity.metadataPresent !== true ||
    evidence.integrity.agentParity.required !== true ||
    evidence.integrity.agentParity.status !== "passed" ||
    evidence.summary.totalTrials !== 1 ||
    evidence.summary.agentParityStatus !== "passed" ||
    evidence.summary.agentParityExpectedAlphaFingerprintConsistent !== true ||
    evidence.trials.length !== 1
  ) {
    throw new Error(`Campaign trial is missing one strict-parity official grade: ${trial.id}`);
  }
  if (path.resolve(evidence.runDir) !== path.resolve(trial.expectedRunDir)) {
    throw new Error(`Campaign evidence run directory does not match trial identity: ${trial.id}`);
  }
  if (evidence.id !== receipt.evidenceId || evidence.manifest?.id !== undefined && evidence.manifest.id !== trial.manifest.id) {
    throw new Error(`Campaign evidence identity does not match the official receipt: ${trial.id}`);
  }
  const officialTrial = evidence.trials[0]!;
  const datasetTaskId = nonEmptyString(plan.baseManifest.datasetName)
    ? `${plan.baseManifest.datasetName}/${trial.taskId}`
    : undefined;
  if (officialTrial.taskId !== trial.taskId && officialTrial.taskId !== datasetTaskId) {
    throw new Error(`Campaign official grade task identity does not match the pinned trial: ${trial.id}`);
  }
  if (typeof officialTrial.isResolved !== "boolean") {
    throw new Error(`Campaign trial has no boolean official grader result: ${trial.id}`);
  }
  const parity = officialTrial.agentParity;
  const parityMode = officialTrial.parityMode;
  const parityProtocol = parity?.protocol as string | undefined;
  const currentRelease = parity as (typeof parity & {
    readonly releaseTaskId?: unknown;
    readonly releaseTaskBindingSha256?: unknown;
    readonly officialGraderHandoffFingerprint?: unknown;
    readonly officialGraderTrialName?: unknown;
    readonly officialGraderContainerId?: unknown;
    readonly officialGraderRuntimeBindingSha256?: unknown;
  }) | undefined;
  const currentTaskMatchesOfficialTrial = (
    parityProtocol !== OMEGA_ALPHA_PARITY_RECEIPT_V4 &&
    parityProtocol !== OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_V1
  ) || (
    typeof currentRelease?.releaseTaskId === "string" &&
    currentRelease.releaseTaskId === trial.taskId &&
    officialTaskIdentityMatches(officialTrial.taskId, currentRelease.releaseTaskId) &&
    sha256(currentRelease.releaseTaskBindingSha256)
  );
  const officialGraderHandoffMatches = parityProtocol !== OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_V1 || (
    sha256(currentRelease?.officialGraderHandoffFingerprint) &&
    currentRelease?.officialGraderTrialName === officialTrial.trialName &&
    typeof currentRelease.officialGraderContainerId === "string" &&
    HARBOR_CONTAINER_ID.test(currentRelease.officialGraderContainerId) &&
    sha256(currentRelease.officialGraderRuntimeBindingSha256)
  );
  if (
    officialTrial.agentParityStatus !== "present" ||
    parity === undefined ||
    (parityProtocol !== "omega-agent-parity-receipt/v1" &&
      parityProtocol !== OMEGA_ALPHA_PARITY_RECEIPT_V4 &&
      parityProtocol !== OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_V1) ||
    parity.profileId !== "alpha-parity-v1" ||
    !sha256(parity.sharedFingerprint) ||
    parityMode?.profileId !== "alpha-parity-v1" ||
    parityMode.attemptCount !== 1 ||
    Object.values(parityMode.benchmarkSide).some(Boolean) ||
    !currentTaskMatchesOfficialTrial ||
    !officialGraderHandoffMatches ||
    evidence.summary.agentParityExpectedAlphaFingerprint !== parity.sharedFingerprint
  ) {
    throw new Error(`Campaign trial strict agent-parity evidence is invalid: ${trial.id}`);
  }
  if (
    plan.expectedAgentParityFingerprint !== undefined &&
    parity.sharedFingerprint !== plan.expectedAgentParityFingerprint
  ) {
    throw new Error(`Campaign trial agent-parity fingerprint drifted from the pinned plan: ${trial.id}`);
  }
  const gradingStatus = receiptGradingStatus(receipt);
  if (
    (officialTrial.isResolved && gradingStatus !== "passed") ||
    (!officialTrial.isResolved && gradingStatus === "passed")
  ) {
    throw new Error(`Campaign official grade disagrees with the execution receipt: ${trial.id}`);
  }
  const bridgeVerification = officialTrial.bridgeVerification;
  if (
    bridgeVerification?.passed !== true ||
    bridgeVerification.status !== "passed" ||
    bridgeVerification.missingFields.length !== 0 ||
    !nonEmptyString(bridgeVerification.verificationCommand) ||
    !nonEmptyString(bridgeVerification.observedOutput) ||
    !nonEmptyString(bridgeVerification.assetGrounding) ||
    !nonEmptyString(bridgeVerification.notStubReason) ||
    !sha256(bridgeVerification.executedCommand?.commandSha256) ||
    bridgeVerification.executedCommand.exitCode !== 0 ||
    bridgeVerification.executedCommand.timedOut !== false ||
    evidence.summary.bridgeVerificationPassed !== 1 ||
    (evidence.summary.bridgeVerificationFailed ?? 0) !== 0 ||
    (evidence.summary.bridgeVerificationMissing ?? 0) !== 0 ||
    evidence.summary.bridgeVerificationExecutedCommandMatched !== 1 ||
    (evidence.summary.bridgeVerificationExecutedCommandMissing ?? 0) !== 0 ||
    (evidence.summary.bridgeVerificationExecutedCommandFailed ?? 0) !== 0
  ) {
    throw new Error(`Campaign trial cannot emit promotion evidence without passed bridge verification: ${trial.id}`);
  }
  const integrityCounts = [
    evidence.summary.integrityViolations,
    officialTrial.integrityViolations,
    evidence.integrity.bridgeIntegrityViolations,
    evidence.summary.blockedIntegrityAttempts ?? 0,
    officialTrial.blockedIntegrityAttempts ?? 0,
    evidence.integrity.bridgeBlockedIntegrityAttempts ?? 0
  ];
  if (integrityCounts.some((count) => count !== 0)) {
    throw new Error(`Campaign trial cannot emit promotion evidence with integrity violations or blocked integrity attempts: ${trial.id}`);
  }
  return {
    evidenceId: evidence.id,
    evidencePath: receipt.evidencePath!,
    trialName: officialTrial.trialName,
    isResolved: officialTrial.isResolved,
    failureMode: officialTrial.failureMode,
    agentParityFingerprint: parity.sharedFingerprint
  };
}

function assertStoredReceiptIntegrity(receipt: TerminalBenchOfficialCampaignTrialReceipt): void {
  const official = receipt.officialRunReceipt;
  if (
    official.manifestId !== receipt.manifestId ||
    official.expectedRunDir === undefined ||
    path.resolve(official.expectedRunDir) !== path.resolve(receipt.expectedRunDir) ||
    official.evidenceId !== receipt.grade.evidenceId ||
    official.evidencePath !== receipt.grade.evidencePath ||
    official.status !== "succeeded" ||
    official.exitCode !== 0 ||
    official.integrity.imported !== true ||
    official.integrity.datasetPinned !== true ||
    official.integrity.agentParity.required !== true ||
    official.integrity.agentParity.status !== "passed" ||
    !["passed", "failed", "timeout_failure"].includes(receiptGradingStatus(official)) ||
    (receipt.grade.isResolved && receiptGradingStatus(official) !== "passed") ||
    (!receipt.grade.isResolved && receiptGradingStatus(official) === "passed")
  ) {
    throw new Error(`Official campaign trial receipt has invalid grader linkage: ${receipt.trialId}`);
  }
}

function assertAggregateSummary(
  plan: TerminalBenchOfficialCampaignPlan,
  summary: TerminalBenchOfficialCampaignRunSummary
): void {
  if (
    summary.plannedTrials !== plan.totalTrials ||
    summary.completedOfficialGraderTrials !== plan.totalTrials ||
    summary.completedIntegrationTrials !== 0 ||
    summary.dryRunTrials !== 0 ||
    summary.resolvedOfficialGraderTrials + summary.unresolvedOfficialGraderTrials !== plan.totalTrials ||
    summary.failedTrials !== 0 ||
    summary.retryableUngradedFailures !== 0 ||
    summary.remainingTrials !== 0
  ) {
    throw new Error("Campaign aggregate receipt requires a complete, exclusively official grader-backed state.");
  }
}

function isAggregateSummary(value: Record<string, unknown>): value is Record<
  | "plannedTrials"
  | "completedOfficialGraderTrials"
  | "resolvedOfficialGraderTrials"
  | "unresolvedOfficialGraderTrials"
  | "failedTrials"
  | "remainingTrials",
  number
> {
  const fields = [
    "plannedTrials",
    "completedOfficialGraderTrials",
    "resolvedOfficialGraderTrials",
    "unresolvedOfficialGraderTrials",
    "failedTrials",
    "remainingTrials"
  ] as const;
  return fields.every((field) => Number.isInteger(value[field]) && Number(value[field]) >= 0);
}

function isScaleStage(value: unknown): value is TerminalBenchOfficialCampaignScaleStage {
  return TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES.some((stage) => stage === value);
}

function receiptGradingStatus(receipt: TerminalBenchOfficialRunExecutionReceipt): string {
  const grading = isRecord(receipt.metadata?.grading) ? receipt.metadata.grading : undefined;
  return typeof grading?.status === "string" ? grading.status : "missing";
}

function officialTaskIdentityMatches(officialTaskId: string, releaseTaskId: string): boolean {
  return officialTaskId === releaseTaskId ||
    officialTaskId.endsWith(`/${releaseTaskId}`) ||
    releaseTaskId.endsWith(`/${officialTaskId}`);
}

function stableFingerprint(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function sha256(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}
