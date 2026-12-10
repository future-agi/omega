import {
  TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES,
  assertTerminalBenchOfficialCampaignExactParityProofMatchesManifest,
  createTerminalBenchOfficialCampaignPlan,
  type TerminalBenchOfficialCampaignExactParityProof,
  type TerminalBenchOfficialCampaignPlan,
  type TerminalBenchOfficialCampaignScaleStage
} from "./official-campaign-plan.js";
import {
  assertTerminalBenchOfficialCampaignPromotionReceipt,
  type TerminalBenchOfficialCampaignReceipt
} from "./official-campaign-receipt.js";
import type { TerminalBenchOfficialRunManifest } from "./types.js";

export interface TerminalBenchOfficialCampaignStagePlanOptions {
  readonly campaignId: string;
  readonly manifest: TerminalBenchOfficialRunManifest;
  readonly stage: TerminalBenchOfficialCampaignScaleStage;
  readonly concurrency: number;
  readonly exactParityProof: TerminalBenchOfficialCampaignExactParityProof;
  readonly previousCampaignReceipt?: TerminalBenchOfficialCampaignReceipt;
  readonly now?: string;
}

/** Creates a spend-gated plan for one stage of the canonical 1 -> 10 -> 100 -> 1,000 -> 10,000 ladder. */
export function createTerminalBenchOfficialCampaignStagePlan(
  options: TerminalBenchOfficialCampaignStagePlanOptions
): TerminalBenchOfficialCampaignPlan {
  assertTerminalBenchOfficialCampaignExactParityProofMatchesManifest({
    manifest: options.manifest,
    exactParityProof: options.exactParityProof
  });
  const previousStage = previousStageFor(options.stage);
  if (previousStage === undefined) {
    if (options.previousCampaignReceipt !== undefined) {
      throw new Error("The 1-trial campaign must not reference a prior stage receipt.");
    }
  } else {
    if (options.previousCampaignReceipt === undefined) {
      throw new Error(`The ${options.stage}-trial campaign requires the completed ${previousStage}-trial receipt.`);
    }
    assertTerminalBenchOfficialCampaignPromotionReceipt({
      receipt: options.previousCampaignReceipt,
      expectedStage: previousStage,
      exactParityProof: options.exactParityProof
    });
  }
  return createTerminalBenchOfficialCampaignPlan({
    campaignId: options.campaignId,
    manifest: options.manifest,
    totalTrials: options.stage,
    concurrency: options.concurrency,
    expectedAgentParityFingerprint: options.exactParityProof.sharedFingerprint,
    scaleStage: options.stage,
    ...(options.previousCampaignReceipt !== undefined
      ? { previousCampaignReceiptId: options.previousCampaignReceipt.id }
      : {}),
    exactParityProofId: options.exactParityProof.id,
    ...(options.now !== undefined ? { now: options.now } : {})
  });
}

/** Revalidates proof and prior-stage authority before a parsed plan can launch. */
export function assertTerminalBenchOfficialCampaignStagePlanGate(input: {
  readonly plan: TerminalBenchOfficialCampaignPlan;
  readonly exactParityProof: TerminalBenchOfficialCampaignExactParityProof;
  readonly previousCampaignReceipt?: TerminalBenchOfficialCampaignReceipt;
}): void {
  const stage = input.plan.scaleStage;
  if (
    stage === undefined ||
    !TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES.includes(stage) ||
    input.plan.totalTrials !== stage ||
    input.plan.expectedAgentParityFingerprint !== input.exactParityProof.sharedFingerprint ||
    input.plan.exactParityProofId !== input.exactParityProof.id ||
    input.plan.integrity.exactParityProofRequired !== true
  ) {
    throw new Error("Official campaign execution requires a canonical 1, 10, 100, 1000, or 10000 plan with the exact parity proof used to create it.");
  }
  assertTerminalBenchOfficialCampaignExactParityProofMatchesManifest({
    manifest: input.plan.baseManifest,
    exactParityProof: input.exactParityProof
  });
  const previousStage = previousStageFor(stage);
  if (previousStage === undefined) {
    if (input.plan.previousCampaignReceiptId !== undefined || input.previousCampaignReceipt !== undefined) {
      throw new Error("The 1-trial campaign cannot use a previous campaign receipt.");
    }
    return;
  }
  if (
    input.previousCampaignReceipt === undefined ||
    input.plan.previousCampaignReceiptId !== input.previousCampaignReceipt.id
  ) {
    throw new Error(`The ${stage}-trial campaign requires its exact ${previousStage}-trial promotion receipt.`);
  }
  assertTerminalBenchOfficialCampaignPromotionReceipt({
    receipt: input.previousCampaignReceipt,
    expectedStage: previousStage,
    exactParityProof: input.exactParityProof
  });
}

export function previousTerminalBenchOfficialCampaignStage(
  stage: TerminalBenchOfficialCampaignScaleStage
): TerminalBenchOfficialCampaignScaleStage | undefined {
  return previousStageFor(stage);
}

function previousStageFor(
  stage: TerminalBenchOfficialCampaignScaleStage
): TerminalBenchOfficialCampaignScaleStage | undefined {
  const index = TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES.indexOf(stage);
  if (index < 0) {
    throw new Error("Campaign stage must be one of 1, 10, 100, 1000, or 10000.");
  }
  return TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES[index - 1];
}
