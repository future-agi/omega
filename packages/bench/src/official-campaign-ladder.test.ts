import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTerminalBenchOfficialRunManifest } from "./official-adapter.js";
import {
  TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES,
  createTerminalBenchOfficialCampaignExactParityProof,
  createTerminalBenchOfficialCampaignPlan,
  expandTerminalBenchOfficialCampaignTrial,
  parseTerminalBenchOfficialCampaignPlan,
  type TerminalBenchOfficialCampaignExactParityProof,
  type TerminalBenchOfficialCampaignPlan,
  type TerminalBenchOfficialCampaignScaleStage
} from "./official-campaign-plan.js";
import {
  OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_RECEIPT_PROTOCOL,
  assertTerminalBenchOfficialCampaignPromotionReceipt,
  parseTerminalBenchOfficialCampaignReceipt,
  type TerminalBenchOfficialCampaignReceipt
} from "./official-campaign-receipt.js";
import {
  assertTerminalBenchOfficialCampaignStagePlanGate,
  createTerminalBenchOfficialCampaignStagePlan,
  previousTerminalBenchOfficialCampaignStage
} from "./official-campaign-stages.js";
import type { TerminalBenchOfficialRunManifest } from "./types.js";

const PARITY_FINGERPRINT = "a".repeat(64);
const OTHER_PARITY_FINGERPRINT = "b".repeat(64);

describe("Terminal-Bench official campaign scale ladder", () => {
  it("round-trips deterministic, uncapped, exact-parity stages through 10,000 trials", () => {
    expect(TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES).toEqual([1, 10, 100, 1_000, 10_000]);

    const manifest = campaignManifest();
    const exactParityProof = parityProof(PARITY_FINGERPRINT, manifest);
    let previousReceipt: TerminalBenchOfficialCampaignReceipt | undefined;

    for (const stage of TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES) {
      expect(previousTerminalBenchOfficialCampaignStage(stage)).toBe(previousReceipt?.scaleStage);
      const plan = stagePlan(stage, manifest, exactParityProof, previousReceipt, "2026-07-17T00:00:00.000Z");
      const recreated = stagePlan(stage, manifest, exactParityProof, previousReceipt, "2026-07-17T01:00:00.000Z");
      const parsed = parseTerminalBenchOfficialCampaignPlan(structuredClone(plan));

      expect(plan).toMatchObject({
        totalTrials: stage,
        scaleStage: stage,
        expectedAgentParityFingerprint: exactParityProof.sharedFingerprint,
        exactParityProofId: exactParityProof.id,
        integrity: {
          strictAgentParity: true,
          oneOfficialGradePerTrial: true,
          nestedRunnerConcurrency: 1,
          tokenTurnCostCapsPresent: false,
          exactParityProofRequired: true
        }
      });
      expect(plan.previousCampaignReceiptId).toBe(previousReceipt?.id);
      expect(plan.trials).toHaveLength(stage);
      expect(parsed).toEqual(plan);
      expect(recreated.id).toBe(plan.id);
      expect(recreated.trials[0]?.id).toBe(plan.trials[0]?.id);
      expect(recreated.trials[stage - 1]?.id).toBe(plan.trials[stage - 1]?.id);

      const lastTrial = expandTerminalBenchOfficialCampaignTrial(plan, plan.trials[stage - 1]!);
      expect(lastTrial.manifest.nAttempts).toBe(1);
      expect(lastTrial.manifest.nConcurrent).toBe(1);
      expect(lastTrial.manifest.agentKwargs).toContain("omega_agent_parity=1");

      assertTerminalBenchOfficialCampaignStagePlanGate({
        plan: parsed,
        exactParityProof,
        ...(previousReceipt !== undefined ? { previousCampaignReceipt: previousReceipt } : {})
      });
      const receipt = promotionReceipt(plan);
      expect(receipt.trialReceiptIds).toHaveLength(stage);
      expect(parseTerminalBenchOfficialCampaignReceipt(structuredClone(receipt))).toEqual(receipt);
      assertTerminalBenchOfficialCampaignPromotionReceipt({
        receipt,
        expectedStage: stage,
        exactParityProof
      });
      previousReceipt = receipt;
    }

    expect(previousReceipt).toMatchObject({
      scaleStage: 10_000,
      summary: {
        plannedTrials: 10_000,
        completedOfficialGraderTrials: 10_000,
        resolvedOfficialGraderTrials: 10_000
      },
      integrity: {
        officialGradesOnly: true,
        strictAgentParity: true,
        tokenTurnCostCapsPresent: false
      }
    });
  }, 30_000);

  it("rejects skipped, unresolved, sparse, capped, or parity-drifted predecessors at 10,000", () => {
    const manifest = campaignManifest();
    const exactParityProof = parityProof(PARITY_FINGERPRINT, manifest);
    const receipts = new Map<TerminalBenchOfficialCampaignScaleStage, TerminalBenchOfficialCampaignReceipt>();
    let previousReceipt: TerminalBenchOfficialCampaignReceipt | undefined;

    for (const stage of [1, 10, 100, 1_000] as const) {
      const plan = stagePlan(stage, manifest, exactParityProof, previousReceipt, "2026-07-17T02:00:00.000Z");
      previousReceipt = promotionReceipt(plan);
      receipts.set(stage, previousReceipt);
    }

    const thousandReceipt = receipts.get(1_000)!;
    expect(() => stagePlan(10_000, manifest, exactParityProof, undefined)).toThrow(/requires.*1000-trial receipt/i);
    expect(() => stagePlan(10_000, manifest, exactParityProof, receipts.get(100))).toThrow(/not eligible to promote/i);

    const unresolvedReceipt = rewriteReceipt(thousandReceipt, {
      summary: {
        ...thousandReceipt.summary,
        resolvedOfficialGraderTrials: 999,
        unresolvedOfficialGraderTrials: 1
      }
    });
    expect(() => stagePlan(10_000, manifest, exactParityProof, unresolvedReceipt)).toThrow(/not eligible to promote/i);

    const sparseReceipt = rewriteReceipt(thousandReceipt, {
      trialReceiptIds: thousandReceipt.trialReceiptIds.slice(0, 999)
    });
    expect(() => stagePlan(10_000, manifest, exactParityProof, sparseReceipt)).toThrow(/not eligible to promote/i);

    expect(() => stagePlan(
      10_000,
      manifest,
      parityProof(OTHER_PARITY_FINGERPRINT, manifest),
      thousandReceipt
    )).toThrow(/not eligible to promote/i);

    expect(() => stagePlan(
      10_000,
      campaignManifest(["omega_agent_parity=1", "omega_max_turns=12"]),
      exactParityProof,
      thousandReceipt
    )).toThrow(/turn.*caps|caps.*turn/i);
    // Builds the real 1 -> 10 -> 100 -> 1000 ladder (1,111 hashed trials): ~4 s unloaded, so it needs
    // headroom beyond vitest's 5 s default when the suite shares the machine or runs under coverage.
  }, 60_000);

  it("rejects proof model drift when planning and launching a parsed plan", () => {
    const manifest = campaignManifest();
    const driftedProof = parityProof(PARITY_FINGERPRINT, manifest, { model: "openai/other" });

    expect(() => stagePlan(1, manifest, driftedProof, undefined)).toThrow(
      /proof model and providerId must exactly match manifest\.model/i
    );

    const persistedPlan = ungatedStageOnePlan(manifest, driftedProof);
    const parsedPlan = parseTerminalBenchOfficialCampaignPlan(structuredClone(persistedPlan));
    expect(parsedPlan).toEqual(persistedPlan);
    expect(() => assertTerminalBenchOfficialCampaignStagePlanGate({
      plan: parsedPlan,
      exactParityProof: driftedProof
    })).toThrow(/proof model and providerId must exactly match manifest\.model/i);
  });

  it("rejects proof provider-id drift when planning and launching a parsed plan", () => {
    const manifest = campaignManifest();
    const driftedProof = parityProof(PARITY_FINGERPRINT, manifest, { providerId: "other-route" });

    expect(() => stagePlan(1, manifest, driftedProof, undefined)).toThrow(
      /proof model and providerId must exactly match manifest\.model/i
    );

    const persistedPlan = ungatedStageOnePlan(manifest, driftedProof);
    const parsedPlan = parseTerminalBenchOfficialCampaignPlan(structuredClone(persistedPlan));
    expect(parsedPlan).toEqual(persistedPlan);
    expect(() => assertTerminalBenchOfficialCampaignStagePlanGate({
      plan: parsedPlan,
      exactParityProof: driftedProof
    })).toThrow(/proof model and providerId must exactly match manifest\.model/i);
  });

  it("rejects provider or OAuth route drift when planning and launching a parsed plan", () => {
    const manifest = campaignManifest();
    const driftedRoutes = [
      { backend: "anthropic" },
      { provider: "anthropic" },
      { openAiOAuthUsed: false }
    ] as const;

    for (const drift of driftedRoutes) {
      const driftedProof = parityProof(PARITY_FINGERPRINT, manifest, drift);
      expect(() => stagePlan(1, manifest, driftedProof, undefined)).toThrow(/OpenAI OAuth route proof/i);

      const persistedPlan = ungatedStageOnePlan(manifest, driftedProof);
      const parsedPlan = parseTerminalBenchOfficialCampaignPlan(structuredClone(persistedPlan));
      expect(parsedPlan).toEqual(persistedPlan);
      expect(() => assertTerminalBenchOfficialCampaignStagePlanGate({
        plan: parsedPlan,
        exactParityProof: driftedProof
      })).toThrow(/OpenAI OAuth route proof/i);
    }
  }, 60_000);
});

function stagePlan(
  stage: TerminalBenchOfficialCampaignScaleStage,
  manifest: TerminalBenchOfficialRunManifest,
  exactParityProof: TerminalBenchOfficialCampaignExactParityProof,
  previousCampaignReceipt: TerminalBenchOfficialCampaignReceipt | undefined,
  now = "2026-07-17T00:00:00.000Z"
): TerminalBenchOfficialCampaignPlan {
  return createTerminalBenchOfficialCampaignStagePlan({
    campaignId: "beta-hardening",
    manifest,
    stage,
    concurrency: Math.min(stage, 64),
    exactParityProof,
    ...(previousCampaignReceipt !== undefined ? { previousCampaignReceipt } : {}),
    now
  });
}

function promotionReceipt(
  plan: TerminalBenchOfficialCampaignPlan
): TerminalBenchOfficialCampaignReceipt {
  const shape: Omit<TerminalBenchOfficialCampaignReceipt, "id"> = {
    protocol: OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_RECEIPT_PROTOCOL,
    createdAt: "2026-07-17T00:30:00.000Z",
    campaignId: plan.campaignId,
    planId: plan.id,
    ...(plan.scaleStage !== undefined ? { scaleStage: plan.scaleStage } : {}),
    ...(plan.previousCampaignReceiptId !== undefined
      ? { previousCampaignReceiptId: plan.previousCampaignReceiptId }
      : {}),
    ...(plan.exactParityProofId !== undefined ? { exactParityProofId: plan.exactParityProofId } : {}),
    agentParityFingerprint: plan.expectedAgentParityFingerprint!,
    executionMode: "official",
    trialReceiptIds: plan.trials.map((trial) => `receipt-${trial.id}`),
    summary: {
      plannedTrials: plan.totalTrials,
      completedOfficialGraderTrials: plan.totalTrials,
      resolvedOfficialGraderTrials: plan.totalTrials,
      unresolvedOfficialGraderTrials: 0,
      failedTrials: 0,
      remainingTrials: 0
    },
    integrity: {
      officialHarness: true,
      officialGradesOnly: true,
      strictAgentParity: true,
      exactParityProof: true,
      campaignComplete: true,
      dryRun: false,
      integrationTest: false,
      tokenTurnCostCapsPresent: false
    }
  };
  return withReceiptId(shape);
}

function ungatedStageOnePlan(
  manifest: TerminalBenchOfficialRunManifest,
  exactParityProof: TerminalBenchOfficialCampaignExactParityProof
): TerminalBenchOfficialCampaignPlan {
  return createTerminalBenchOfficialCampaignPlan({
    campaignId: "legacy-route-plan",
    manifest,
    totalTrials: 1,
    concurrency: 1,
    expectedAgentParityFingerprint: exactParityProof.sharedFingerprint,
    scaleStage: 1,
    exactParityProofId: exactParityProof.id,
    now: "2026-07-17T03:00:00.000Z"
  });
}

function rewriteReceipt(
  receipt: TerminalBenchOfficialCampaignReceipt,
  patch: Partial<Omit<TerminalBenchOfficialCampaignReceipt, "id">>
): TerminalBenchOfficialCampaignReceipt {
  const { id: _id, ...shape } = receipt;
  return withReceiptId({ ...shape, ...patch });
}

function withReceiptId(
  shape: Omit<TerminalBenchOfficialCampaignReceipt, "id">
): TerminalBenchOfficialCampaignReceipt {
  return {
    ...shape,
    id: `tb_official_campaign_receipt_${stableFingerprint(shape).slice(0, 16)}`
  };
}

function campaignManifest(
  agentKwargs: readonly string[] = ["omega_agent_parity=1", "omega_runtime_mode=standard"]
): TerminalBenchOfficialRunManifest {
  return createTerminalBenchOfficialRunManifest({
    runner: "harbor",
    harborExecutable: process.execPath,
    agent: "omega",
    model: "openai/test",
    dataset: "terminal-bench@2.0",
    outputPath: "jobs/beta-hardening",
    taskIds: ["task-a", "task-b", "task-c"],
    nConcurrent: 8,
    nAttempts: 5,
    agentKwargs,
    agentEnv: ["OMEGA_TB_AGENT_PARITY=1"]
  });
}

function parityProof(
  sharedFingerprint: string,
  manifest: TerminalBenchOfficialRunManifest,
  routeOverrides: Partial<Pick<
    TerminalBenchOfficialCampaignExactParityProof,
    "backend" | "provider" | "providerId" | "model" | "openAiOAuthUsed"
  >> = {}
): TerminalBenchOfficialCampaignExactParityProof {
  return createTerminalBenchOfficialCampaignExactParityProof({
    receiptProtocol: "omega-agent-parity-receipt/v1",
    profileId: "alpha-parity-v1",
    sharedFingerprint,
    backend: "openai",
    provider: "openai",
    providerId: "openai/test",
    model: "openai/test",
    openAiOAuthUsed: true,
    ...routeOverrides,
    standardBridge: true,
    singleRelay: true,
    replayDisabled: true,
    rsiEnabled: false,
    unboundedRuntime: true,
    runtimeCapsApplied: false,
    successfulControllerRuns: 1,
    benchmarkSideExtras: 0
  }, "ladder fixture", manifest);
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
