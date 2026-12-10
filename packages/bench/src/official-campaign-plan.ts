import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  createTerminalBenchOfficialVerifierIsolation,
  OMEGA_HARBOR_VERIFIER_IMPORT_PATH,
  OMEGA_HARBOR_VERIFIER_PREFLIGHT_PLUGIN_IMPORT_PATH,
  resolveTerminalBenchOfficialExecutable,
  terminalBenchOfficialExecutableSha256,
  terminalBenchOfficialRunManifestId,
  terminalBenchOfficialVerifierIsolationKwargs
} from "./official-adapter.js";
import type {
  TerminalBenchOfficialRunManifest,
  TerminalBenchOfficialVerifierIsolation
} from "./types.js";

export const TERMINAL_BENCH_OFFICIAL_CAMPAIGN_MAX_TRIALS = 10_000;
export const OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_PLAN_PROTOCOL =
  "omega-terminal-bench-official-campaign-plan/v1" as const;
export const OMEGA_TERMINAL_BENCH_EXACT_PARITY_PROOF_PROTOCOL =
  "omega-terminal-bench-exact-parity-proof/v1" as const;
export const OMEGA_TERMINAL_BENCH_EXACT_PARITY_MANIFEST_BINDING_PROTOCOL =
  "omega-terminal-bench-exact-parity-manifest-binding/v1" as const;
export const TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES = [1, 10, 100, 1_000, 10_000] as const;

export type TerminalBenchOfficialCampaignScaleStage =
  (typeof TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES)[number];

/**
 * Safe, portable projection of the exact alpha-parity evidence required before
 * an operator can create an official scale stage. It intentionally contains no
 * prompt, credentials, or task material.
 */
export interface TerminalBenchOfficialCampaignExactParityProof {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_EXACT_PARITY_PROOF_PROTOCOL;
  readonly id: string;
  readonly receiptProtocol: "omega-agent-parity-receipt/v1";
  readonly profileId: "alpha-parity-v1";
  readonly sharedFingerprint: string;
  readonly backend: string;
  readonly provider: string;
  readonly providerId: string;
  readonly model: string;
  readonly openAiOAuthUsed: boolean;
  readonly standardBridge: true;
  readonly singleRelay: true;
  readonly replayDisabled: true;
  readonly rsiEnabled: false;
  readonly unboundedRuntime: true;
  readonly runtimeCapsApplied: false;
  readonly successfulControllerRuns: 1;
  readonly benchmarkSideExtras: 0;
  /**
   * Present when the proof is prepared for an official campaign manifest. The
   * digests bind the proof to the complete launch identity without embedding
   * environment values beyond those already committed by the manifest.
   */
  readonly manifestBinding?: TerminalBenchOfficialCampaignExactParityManifestBinding;
}

export interface TerminalBenchOfficialCampaignExactParityManifestBinding {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_EXACT_PARITY_MANIFEST_BINDING_PROTOCOL;
  readonly manifestId: string;
  readonly commandRunnerEnvFingerprint: string;
  readonly launchIdentityFingerprint: string;
  readonly parityInputsFingerprint: string;
}

export interface TerminalBenchOfficialCampaignPlanOptions {
  readonly campaignId: string;
  readonly manifest: TerminalBenchOfficialRunManifest;
  readonly totalTrials: number;
  /** Number of independent one-trial Harbor jobs allowed to run at once. */
  readonly concurrency: number;
  /** Optional canonical alpha-parity fingerprint. The first valid grade pins it when omitted. */
  readonly expectedAgentParityFingerprint?: string;
  /** Set only for an explicit stage in the canonical 1 -> 10 -> 100 -> 1000 -> 10000 ladder. */
  readonly scaleStage?: TerminalBenchOfficialCampaignScaleStage;
  /** Required lineage for every canonical stage after the initial 1-trial plan. */
  readonly previousCampaignReceiptId?: string;
  /** Content-addressed exact-parity proof required for a scale stage. */
  readonly exactParityProofId?: string;
  readonly now?: string;
  /** Explicit launch context for deterministic manifest materialization. */
  readonly launchIdentity?: TerminalBenchOfficialCampaignLaunchIdentityContext;
}

export interface TerminalBenchOfficialCampaignLaunchIdentityContext {
  /** Absolute working directory used to resolve relative campaign output paths. */
  readonly cwd?: string;
  /** Inherited PATH used only while materializing a bare runner executable. */
  readonly executableSearchPath?: string;
}

export interface TerminalBenchOfficialCampaignTrialPlan {
  readonly id: string;
  readonly ordinal: number;
  readonly taskId: string;
  readonly repetition: number;
  readonly jobName: string;
  readonly expectedRunDir: string;
  readonly manifestId: string;
}

export interface TerminalBenchOfficialCampaignPlan {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_PLAN_PROTOCOL;
  readonly id: string;
  readonly campaignId: string;
  readonly createdAt: string;
  readonly baseManifest: TerminalBenchOfficialRunManifest;
  readonly totalTrials: number;
  readonly concurrency: number;
  readonly outputPath: string;
  readonly expectedAgentParityFingerprint?: string;
  readonly scaleStage?: TerminalBenchOfficialCampaignScaleStage;
  readonly previousCampaignReceiptId?: string;
  readonly exactParityProofId?: string;
  readonly trials: readonly TerminalBenchOfficialCampaignTrialPlan[];
  readonly accounting: {
    readonly plannedTrials: number;
    readonly completedOfficialGraderTrials: 0;
    readonly completedIntegrationTrials: 0;
    readonly dryRunTrials: 0;
  };
  readonly integrity: {
    readonly officialHarness: true;
    readonly datasetPinned: true;
    readonly strictAgentParity: true;
    readonly oneOfficialGradePerTrial: true;
    readonly campaignConcurrencyExplicit: true;
    readonly nestedRunnerConcurrency: 1;
    readonly tokenTurnCostCapsPresent: false;
    readonly exactParityProofRequired: boolean;
    readonly namespaceIsolatedVerifierRequired: true;
    readonly hostPrivateAuthorityRequired: true;
  };
}

export interface TerminalBenchOfficialCampaignExpandedTrial extends TerminalBenchOfficialCampaignTrialPlan {
  readonly campaignId: string;
  readonly planId: string;
  readonly expectedAgentParityFingerprint?: string;
  readonly manifest: TerminalBenchOfficialRunManifest;
}

export function createTerminalBenchOfficialCampaignPlan(
  options: TerminalBenchOfficialCampaignPlanOptions
): TerminalBenchOfficialCampaignPlan {
  const campaignId = requiredIdentifier(options.campaignId, "campaignId");
  assertTerminalBenchOfficialCampaignBaseManifest(options.manifest);
  const exactParityProofId = optionalIdentifier(options.exactParityProofId, "exactParityProofId");
  const baseManifest = materializeCampaignBaseManifest(
    options.manifest,
    options.launchIdentity
  );
  assertTerminalBenchOfficialCampaignBaseManifest(baseManifest);
  assertBoundCampaignLaunchIdentity(baseManifest);
  const totalTrials = boundedPositiveInteger(
    options.totalTrials,
    "totalTrials",
    TERMINAL_BENCH_OFFICIAL_CAMPAIGN_MAX_TRIALS
  );
  const concurrency = boundedPositiveInteger(options.concurrency, "concurrency", totalTrials);
  const outputPath = requiredText(baseManifest.outputPath, "manifest.outputPath");
  const expectedAgentParityFingerprint = optionalSha256(
    options.expectedAgentParityFingerprint,
    "expectedAgentParityFingerprint"
  );
  const scaleStage = optionalScaleStage(options.scaleStage);
  const previousCampaignReceiptId = optionalIdentifier(
    options.previousCampaignReceiptId,
    "previousCampaignReceiptId"
  );
  assertScaleStageLineage({
    scaleStage,
    totalTrials,
    expectedAgentParityFingerprint,
    previousCampaignReceiptId,
    exactParityProofId
  });
  const taskIds = baseManifest.taskIds.map((taskId, index) => requiredText(taskId, `manifest.taskIds[${index}]`));
  if (taskIds.length === 0) {
    throw new Error("Official campaigns require an explicit non-empty manifest.taskIds list; dataset discovery stays outside the campaign runner.");
  }
  if (new Set(taskIds).size !== taskIds.length) {
    throw new Error("Official campaign manifest.taskIds must be unique.");
  }

  const planSeed = stableFingerprint({
    campaignId,
    manifestId: baseManifest.id,
    totalTrials,
    concurrency,
    outputPath,
    taskIds,
    expectedAgentParityFingerprint: expectedAgentParityFingerprint ?? null,
    scaleStage: scaleStage ?? null,
    previousCampaignReceiptId: previousCampaignReceiptId ?? null,
    exactParityProofId: exactParityProofId ?? null
  });
  const planId = `tb_official_campaign_${planSeed.slice(0, 16)}`;
  // Verify the module bytes once for the whole synchronous expansion. Every
  // trial shares this base manifest, so re-reading the module per trial adds
  // no drift protection. expandTerminalBenchOfficialCampaignTrial still
  // re-verifies before each launch.
  const verifierIsolation = requiredCampaignVerifierIsolation(baseManifest);
  const repetitions = new Map<string, number>();
  const trials: TerminalBenchOfficialCampaignTrialPlan[] = [];
  for (let ordinal = 0; ordinal < totalTrials; ordinal += 1) {
    const taskId = taskIds[ordinal % taskIds.length]!;
    const repetition = repetitions.get(taskId) ?? 0;
    repetitions.set(taskId, repetition + 1);
    const trialSeed = stableFingerprint({ planId, ordinal, taskId, repetition });
    const trialId = `tbct_${String(ordinal + 1).padStart(5, "0")}_${trialSeed.slice(0, 12)}`;
    const jobName = `${slug(campaignId).slice(0, 38)}-${String(ordinal + 1).padStart(5, "0")}-${trialSeed.slice(0, 8)}`;
    const expectedRunDir = path.join(outputPath, jobName);
    const manifest = materializeCampaignManifest(baseManifest, taskId, jobName, outputPath, verifierIsolation);
    trials.push({
      id: trialId,
      ordinal,
      taskId,
      repetition,
      jobName,
      expectedRunDir,
      manifestId: manifest.id
    });
  }

  return {
    protocol: OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_PLAN_PROTOCOL,
    id: planId,
    campaignId,
    createdAt: options.now ?? new Date().toISOString(),
    baseManifest,
    totalTrials,
    concurrency,
    outputPath,
    ...(expectedAgentParityFingerprint !== undefined ? { expectedAgentParityFingerprint } : {}),
    ...(scaleStage !== undefined ? { scaleStage } : {}),
    ...(previousCampaignReceiptId !== undefined ? { previousCampaignReceiptId } : {}),
    ...(exactParityProofId !== undefined ? { exactParityProofId } : {}),
    trials,
    accounting: {
      plannedTrials: totalTrials,
      completedOfficialGraderTrials: 0,
      completedIntegrationTrials: 0,
      dryRunTrials: 0
    },
    integrity: {
      officialHarness: true,
      datasetPinned: true,
      strictAgentParity: true,
      oneOfficialGradePerTrial: true,
      campaignConcurrencyExplicit: true,
      nestedRunnerConcurrency: 1,
      tokenTurnCostCapsPresent: false,
      exactParityProofRequired: exactParityProofId !== undefined,
      namespaceIsolatedVerifierRequired: true,
      hostPrivateAuthorityRequired: true
    }
  };
}

/**
 * Normalizes the parity evidence emitted by the live alpha surface into the
 * campaign proof identity. The exact boolean claims are deliberate: a bare
 * fingerprint is not sufficient to authorize spend at a larger stage.
 */
export function createTerminalBenchOfficialCampaignExactParityProof(
  raw: unknown,
  label = "Terminal-Bench exact parity proof",
  manifest?: TerminalBenchOfficialRunManifest,
  launchIdentity?: TerminalBenchOfficialCampaignLaunchIdentityContext
): TerminalBenchOfficialCampaignExactParityProof {
  const candidate = isRecord(raw) && isRecord(raw.parityProof) ? raw.parityProof : raw;
  if (
    !isRecord(candidate) ||
    candidate.receiptProtocol !== "omega-agent-parity-receipt/v1" ||
    candidate.profileId !== "alpha-parity-v1" ||
    !sha256(candidate.sharedFingerprint) ||
    !safeRoutingIdentity(candidate.backend) ||
    !safeRoutingIdentity(candidate.provider) ||
    !safeRoutingIdentity(candidate.providerId) ||
    !safeRoutingIdentity(candidate.model) ||
    typeof candidate.openAiOAuthUsed !== "boolean" ||
    candidate.standardBridge !== true ||
    candidate.singleRelay !== true ||
    candidate.replayDisabled !== true ||
    candidate.rsiEnabled !== false ||
    candidate.unboundedRuntime !== true ||
    candidate.runtimeCapsApplied !== false ||
    candidate.successfulControllerRuns !== 1 ||
    candidate.benchmarkSideExtras !== 0
  ) {
    throw new Error(`Exact alpha-parity proof is malformed or incomplete: ${label}`);
  }
  const shape = {
    protocol: OMEGA_TERMINAL_BENCH_EXACT_PARITY_PROOF_PROTOCOL,
    receiptProtocol: "omega-agent-parity-receipt/v1" as const,
    profileId: "alpha-parity-v1" as const,
    sharedFingerprint: candidate.sharedFingerprint,
    backend: candidate.backend,
    provider: candidate.provider,
    providerId: candidate.providerId,
    model: candidate.model,
    openAiOAuthUsed: candidate.openAiOAuthUsed,
    standardBridge: true as const,
    singleRelay: true as const,
    replayDisabled: true as const,
    rsiEnabled: false as const,
    unboundedRuntime: true as const,
    runtimeCapsApplied: false as const,
    successfulControllerRuns: 1 as const,
    benchmarkSideExtras: 0 as const
  };
  const manifestBinding = manifest === undefined
    ? undefined
    : createExactParityManifestBinding(
        canonicalizeTerminalBenchOfficialCampaignManifest(manifest, launchIdentity),
        shape
      );
  if (candidate.manifestBinding !== undefined && stableJson(candidate.manifestBinding) !== stableJson(manifestBinding)) {
    throw new Error(`Exact alpha-parity proof manifest binding does not match: ${label}`);
  }
  return {
    ...shape,
    ...(manifestBinding !== undefined ? { manifestBinding } : {}),
    id: `tb_exact_parity_proof_${stableFingerprint({
      ...shape,
      ...(manifestBinding !== undefined ? { manifestBinding } : {})
    }).slice(0, 16)}`
  };
}

/**
 * Parses a persisted campaign proof artifact. Official command entry points
 * require this stronger form so generic route evidence cannot be replayed for
 * a different launch manifest.
 */
export function parseTerminalBenchOfficialCampaignExactParityProofArtifact(
  raw: unknown,
  label: string,
  manifest: TerminalBenchOfficialRunManifest,
  launchIdentity?: TerminalBenchOfficialCampaignLaunchIdentityContext
): TerminalBenchOfficialCampaignExactParityProof {
  const candidate = isRecord(raw) && isRecord(raw.parityProof) ? raw.parityProof : raw;
  const proof = createTerminalBenchOfficialCampaignExactParityProof(raw, label, manifest, launchIdentity);
  if (
    !isRecord(candidate) ||
    candidate.id !== proof.id ||
    stableJson(candidate.manifestBinding) !== stableJson(proof.manifestBinding)
  ) {
    throw new Error(`Exact alpha-parity proof must be cryptographically bound to this manifest: ${label}`);
  }
  return proof;
}

/** Binds the live private-alpha route proof to the exact official-run model. */
export function assertTerminalBenchOfficialCampaignExactParityProofMatchesManifest(input: {
  readonly manifest: TerminalBenchOfficialRunManifest;
  readonly exactParityProof: TerminalBenchOfficialCampaignExactParityProof;
  readonly launchIdentity?: TerminalBenchOfficialCampaignLaunchIdentityContext;
}): void {
  const manifest = canonicalizeTerminalBenchOfficialCampaignManifest(
    input.manifest,
    input.launchIdentity
  );
  const manifestModel = requiredText(manifest.model, "manifest.model");
  if (
    input.exactParityProof.model !== manifestModel ||
    input.exactParityProof.providerId !== manifestModel
  ) {
    throw new Error(
      "Official campaign exact-parity proof model and providerId must exactly match manifest.model."
    );
  }
  if (
    input.exactParityProof.backend !== "openai" ||
    input.exactParityProof.provider !== "openai" ||
    input.exactParityProof.openAiOAuthUsed !== true
  ) {
    throw new Error(
      "Private-alpha official campaigns require an OpenAI OAuth route proof with backend=openai, provider=openai, and openAiOAuthUsed=true."
    );
  }
  if (input.exactParityProof.manifestBinding === undefined) {
    throw new Error("Official campaign exact-parity proof must be cryptographically bound to its canonical manifest command and runner environment.");
  }
  const expectedBinding = createExactParityManifestBinding(manifest, exactParityProofInputs(input.exactParityProof));
  if (stableJson(input.exactParityProof.manifestBinding) !== stableJson(expectedBinding)) {
    throw new Error("Official campaign exact-parity proof is not bound to this manifest command, runner environment, and parity inputs.");
  }
}

function createExactParityManifestBinding(
  manifest: TerminalBenchOfficialRunManifest,
  parityInputs: ExactParityProofInputs
): TerminalBenchOfficialCampaignExactParityManifestBinding {
  return {
    protocol: OMEGA_TERMINAL_BENCH_EXACT_PARITY_MANIFEST_BINDING_PROTOCOL,
    manifestId: manifest.id,
    commandRunnerEnvFingerprint: stableFingerprint({
      command: manifest.command,
      runnerEnv: manifest.runnerEnv ?? []
    }),
    launchIdentityFingerprint: stableFingerprint({
      launchCwd: manifest.launchCwd,
      launcherExecutableSha256: manifest.launcherExecutableSha256
    }),
    parityInputsFingerprint: stableFingerprint(parityInputs)
  };
}

type ExactParityProofInputs = Omit<
  TerminalBenchOfficialCampaignExactParityProof,
  "id" | "manifestBinding"
>;

function exactParityProofInputs(
  proof: TerminalBenchOfficialCampaignExactParityProof
): ExactParityProofInputs {
  const { id: _id, manifestBinding: _manifestBinding, ...inputs } = proof;
  return inputs;
}

/** Rebuilds deterministic plan contents so persisted plan drift fails closed. */
export function parseTerminalBenchOfficialCampaignPlan(
  raw: unknown,
  label = "Terminal-Bench official campaign plan"
): TerminalBenchOfficialCampaignPlan {
  if (
    !isRecord(raw) ||
    raw.protocol !== OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_PLAN_PROTOCOL ||
    !nonEmptyString(raw.createdAt) ||
    Number.isNaN(Date.parse(raw.createdAt)) ||
    !isRecord(raw.baseManifest) ||
    !Number.isInteger(raw.totalTrials) ||
    !Number.isInteger(raw.concurrency)
  ) {
    throw new Error(`Official campaign plan is malformed: ${label}`);
  }
  assertCampaignManifestShape(raw.baseManifest, label);
  let rebuilt: TerminalBenchOfficialCampaignPlan;
  try {
    rebuilt = createTerminalBenchOfficialCampaignPlan({
      campaignId: stringValue(raw.campaignId, "campaignId", label),
      manifest: raw.baseManifest as unknown as TerminalBenchOfficialRunManifest,
      totalTrials: Number(raw.totalTrials),
      concurrency: Number(raw.concurrency),
      ...(raw.expectedAgentParityFingerprint !== undefined
        ? { expectedAgentParityFingerprint: stringValue(raw.expectedAgentParityFingerprint, "expectedAgentParityFingerprint", label) }
        : {}),
      ...(raw.scaleStage !== undefined
        ? { scaleStage: raw.scaleStage as TerminalBenchOfficialCampaignScaleStage }
        : {}),
      ...(raw.previousCampaignReceiptId !== undefined
        ? { previousCampaignReceiptId: stringValue(raw.previousCampaignReceiptId, "previousCampaignReceiptId", label) }
        : {}),
      ...(raw.exactParityProofId !== undefined
        ? { exactParityProofId: stringValue(raw.exactParityProofId, "exactParityProofId", label) }
        : {}),
      now: raw.createdAt
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Official campaign plan is invalid: ${label}: ${message}`);
  }
  if (stableJson(raw) !== stableJson(rebuilt)) {
    throw new Error(`Official campaign plan does not match its deterministic expansion: ${label}`);
  }
  return rebuilt;
}

export function expandTerminalBenchOfficialCampaignTrial(
  plan: TerminalBenchOfficialCampaignPlan,
  trial: TerminalBenchOfficialCampaignTrialPlan
): TerminalBenchOfficialCampaignExpandedTrial {
  const ownedTrial = plan.trials.find((candidate) => candidate.id === trial.id);
  if (ownedTrial === undefined || stableJson(ownedTrial) !== stableJson(trial)) {
    throw new Error(`Campaign trial does not belong to plan ${plan.id}: ${trial.id}`);
  }
  assertCanonicalCampaignPlanPaths(plan, ownedTrial);
  const manifest = materializeCampaignManifest(
    plan.baseManifest,
    ownedTrial.taskId,
    ownedTrial.jobName,
    plan.outputPath
  );
  if (manifest.id !== ownedTrial.manifestId) {
    throw new Error(`Campaign trial manifest drift detected: ${ownedTrial.id}`);
  }
  return {
    ...ownedTrial,
    campaignId: plan.campaignId,
    planId: plan.id,
    ...(plan.expectedAgentParityFingerprint !== undefined
      ? { expectedAgentParityFingerprint: plan.expectedAgentParityFingerprint }
      : {}),
    manifest
  };
}

/** Materializes the exact launch identity committed by campaign proofs and persisted plans. */
export function canonicalizeTerminalBenchOfficialCampaignManifest(
  manifest: TerminalBenchOfficialRunManifest,
  launchIdentity?: TerminalBenchOfficialCampaignLaunchIdentityContext
): TerminalBenchOfficialRunManifest {
  assertTerminalBenchOfficialCampaignBaseManifest(manifest);
  const canonical = materializeCampaignBaseManifest(manifest, launchIdentity);
  assertTerminalBenchOfficialCampaignBaseManifest(canonical);
  return canonical;
}

export function assertTerminalBenchOfficialCampaignBaseManifest(
  manifest: TerminalBenchOfficialRunManifest
): void {
  if (manifest.runner !== "harbor" || manifest.integrity.usesOfficialHarness !== true) {
    throw new Error("Official campaigns currently require a Harbor official-harness manifest.");
  }
  if (manifest.integrity.datasetPinned !== true) {
    throw new Error("Official campaigns require a pinned dataset manifest.");
  }
  if (
    requiredText(manifest.datasetName, "manifest.datasetName").length === 0 ||
    requiredText(manifest.datasetVersion, "manifest.datasetVersion").toLowerCase() === "head"
  ) {
    throw new Error("Official campaigns require an immutable dataset name and version.");
  }
  if (manifest.command.length === 0 || manifest.args.length === 0) {
    throw new Error("Official campaign manifest command and args cannot be empty.");
  }
  if (!sameStrings(manifest.command, [manifest.executable, ...manifest.args])) {
    throw new Error("Official campaign manifest command does not match executable plus args.");
  }
  const expectedManifestId = terminalBenchOfficialRunManifestId(manifest);
  if (manifest.id !== expectedManifestId) {
    throw new Error("Official campaign manifest id does not match its command and runnerEnv fingerprint.");
  }
  const parityValues = (manifest.agentKwargs ?? [])
    .filter((entry) => assignmentKey(entry) === "omega_agent_parity")
    .map((entry) => assignmentValue(entry));
  if (parityValues.length !== 1 || parityValues[0] !== "1") {
    throw new Error("Official campaigns require exactly one omega_agent_parity=1 agent kwarg.");
  }
  const parityOverride = [
    ...(manifest.agentEnv ?? []),
    ...(manifest.runnerEnv ?? []),
    ...(manifest.verifierEnv ?? [])
  ].find((entry) => {
    const key = assignmentKey(entry);
    return (key === "omega_tb_agent_parity" || key === "omega_agent_parity") && assignmentValue(entry) !== "1";
  });
  if (parityOverride !== undefined) {
    throw new Error("Official campaigns reject a parity environment override that is not exactly 1.");
  }
  assertCampaignVerifierIsolation(manifest);
  assertNoTokenTurnCostCaps(manifest);
}

function materializeCampaignBaseManifest(
  base: TerminalBenchOfficialRunManifest,
  launchIdentity: TerminalBenchOfficialCampaignLaunchIdentityContext | undefined
): TerminalBenchOfficialRunManifest {
  const cwd = canonicalLaunchCwd(launchIdentity?.cwd ?? base.launchCwd);
  if (base.launchCwd !== undefined && cwd !== canonicalLaunchCwd(base.launchCwd)) {
    throw new Error("Official campaign launch identity cwd does not match the persisted manifest.");
  }
  const outputPath = path.resolve(cwd, requiredText(base.outputPath, "manifest.outputPath"));
  const executable = resolveTerminalBenchOfficialExecutable(base.executable, {
    cwd,
    ...(launchIdentity?.executableSearchPath !== undefined
      ? { executableSearchPath: launchIdentity.executableSearchPath }
      : {}),
    ...(base.runnerEnv !== undefined ? { runnerEnv: base.runnerEnv } : {})
  });
  const launcherExecutableSha256 = terminalBenchOfficialExecutableSha256(executable);
  const verifierIsolation = requiredCampaignVerifierIsolation(base);
  const args = rewriteHarborArgs(base.args, { "--jobs-dir": outputPath });
  const command = [executable, ...args];
  return {
    ...base,
    id: terminalBenchOfficialRunManifestId({
      command,
      ...(base.runnerEnv !== undefined ? { runnerEnv: base.runnerEnv } : {}),
      launchCwd: cwd,
      launcherExecutableSha256,
      verifierIsolation
    }),
    executable,
    launchCwd: cwd,
    launcherExecutableSha256,
    command,
    args,
    displayCommand: command.map(shellQuote).join(" "),
    outputPath,
    verifierIsolation
  };
}

function requiredCampaignVerifierIsolation(
  manifest: TerminalBenchOfficialRunManifest
) {
  const isolation = manifest.verifierIsolation;
  if (isolation === undefined) {
    throw new Error(
      "Official campaigns require the namespace-isolated Harbor verifier policy."
    );
  }
  const current = createTerminalBenchOfficialVerifierIsolation({
    modulePath: isolation.modulePath,
    helperImage: isolation.helperImage,
    helperImageDigest: isolation.helperImageDigest,
    helperImageId: isolation.helperImageId
  });
  if (stableJson(current) !== stableJson(isolation)) {
    throw new Error(
      "Official campaign isolated-verifier module or policy binding drift detected."
    );
  }
  return current;
}

function assertCampaignVerifierIsolation(
  manifest: TerminalBenchOfficialRunManifest
): void {
  const isolation = requiredCampaignVerifierIsolation(manifest);
  const pluginPaths = harborOptionValues(manifest.args, "--plugin");
  const verifierPaths = harborOptionValues(
    manifest.args,
    "--verifier-import-path"
  );
  const pluginKwargs = harborOptionValues(manifest.args, "--plugin-kwarg");
  const verifierKwargs = harborOptionValues(manifest.args, "--verifier-kwarg");
  const expectedKwargs = terminalBenchOfficialVerifierIsolationKwargs(isolation);
  if (
    !sameStrings(pluginPaths, [OMEGA_HARBOR_VERIFIER_PREFLIGHT_PLUGIN_IMPORT_PATH]) ||
    !sameStrings(verifierPaths, [OMEGA_HARBOR_VERIFIER_IMPORT_PATH]) ||
    !sameStrings(pluginKwargs, expectedKwargs) ||
    !sameStrings(verifierKwargs, expectedKwargs)
  ) {
    throw new Error(
      "Official campaign command does not carry the exact isolated-verifier "
      + "and preflight policy binding."
    );
  }
  if (
    manifest.args.includes("--disable-verification") ||
    manifest.args.some((entry) => entry.startsWith("--disable-verification="))
  ) {
    throw new Error("Official campaigns cannot disable verification.");
  }
  const moduleDir = path.dirname(isolation.modulePath);
  const pythonPathEntries = (manifest.runnerEnv ?? [])
    .filter((entry) => assignmentKey(entry) === "pythonpath");
  if (
    pythonPathEntries.length !== 1 ||
    !pythonPathEntries[0]!
      .slice(pythonPathEntries[0]!.indexOf("=") + 1)
      .split(path.delimiter)
      .includes(moduleDir)
  ) {
    throw new Error(
      "Official campaign runner PYTHONPATH does not bind the isolated-verifier module."
    );
  }
}

function harborOptionValues(
  args: readonly string[],
  flag: string
): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === flag) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Official campaign command has no value for ${flag}.`);
      }
      values.push(value);
      index += 1;
    } else if (token.startsWith(`${flag}=`)) {
      values.push(token.slice(flag.length + 1));
    }
  }
  return values;
}

function canonicalLaunchCwd(cwd: string | undefined): string {
  const value = cwd ?? process.cwd();
  if (!path.isAbsolute(value)) {
    throw new Error("Official campaign launch identity cwd must be absolute.");
  }
  try {
    const canonical = realpathSync(value);
    if (!statSync(canonical).isDirectory()) {
      throw new Error("not a directory");
    }
    return canonical;
  } catch {
    throw new Error("Official campaign launch identity cwd must be an existing directory.");
  }
}

function assertCanonicalCampaignPlanPaths(
  plan: TerminalBenchOfficialCampaignPlan,
  trial: TerminalBenchOfficialCampaignTrialPlan
): void {
  if (
    !canonicalAbsolutePath(plan.outputPath) ||
    plan.baseManifest.outputPath !== plan.outputPath ||
    !canonicalAbsolutePath(plan.baseManifest.executable) ||
    !canonicalAbsolutePath(plan.baseManifest.launchCwd ?? "") ||
    !sha256(plan.baseManifest.launcherExecutableSha256)
  ) {
    throw new Error(`Campaign plan launch identity is not canonical: ${plan.id}`);
  }
  const expectedRunDir = path.join(plan.outputPath, trial.jobName);
  if (trial.expectedRunDir !== expectedRunDir || !canonicalAbsolutePath(trial.expectedRunDir)) {
    throw new Error(`Campaign trial expectedRunDir drift detected: ${trial.id}`);
  }
}

function canonicalAbsolutePath(value: string): boolean {
  return path.isAbsolute(value) && path.normalize(value) === value;
}

function materializeCampaignManifest(
  base: TerminalBenchOfficialRunManifest,
  taskId: string,
  jobName: string,
  outputPath: string,
  /** Already verified against the module bytes; omitted, it is re-verified here. */
  verifiedIsolation?: TerminalBenchOfficialVerifierIsolation
): TerminalBenchOfficialRunManifest {
  if (!canonicalAbsolutePath(outputPath)) {
    throw new Error("Official campaign trial outputPath must be canonical and absolute.");
  }
  const launchCwd = requiredText(base.launchCwd, "manifest.launchCwd");
  const launcherExecutableSha256 = requiredSha256(
    base.launcherExecutableSha256,
    "manifest.launcherExecutableSha256"
  );
  const args = rewriteHarborArgs(base.args, {
    "--jobs-dir": outputPath,
    "--job-name": jobName,
    "--include-task-name": taskId,
    "--n-concurrent": "1",
    "-k": "1"
  }, ["--exclude-task-name", "--n-tasks"]);
  const command = [base.executable, ...args];
  const verifierIsolation = verifiedIsolation ?? requiredCampaignVerifierIsolation(base);
  const { nTasks: _nTasks, ...withoutNTasks } = base;
  const runKind = base.integrity.runKind === "leaderboard" ? "public-subset" : base.integrity.runKind;
  return {
    ...withoutNTasks,
    id: terminalBenchOfficialRunManifestId({
      command,
      ...(base.runnerEnv !== undefined ? { runnerEnv: base.runnerEnv } : {}),
      launchCwd,
      launcherExecutableSha256,
      verifierIsolation
    }),
    command,
    args,
    displayCommand: command.map(shellQuote).join(" "),
    taskIds: [taskId],
    excludeTaskIds: [],
    nConcurrent: 1,
    nAttempts: 1,
    outputPath,
    runId: jobName,
    jobName,
    verifierIsolation,
    integrity: {
      ...base.integrity,
      leaderboardCompatible: false,
      runKind,
      taskFiltering: true,
      datasetPinned: true
    }
  };
}

function rewriteHarborArgs(
  source: readonly string[],
  replacements: Readonly<Record<string, string>>,
  removedFlags: readonly string[] = []
): string[] {
  const replacedFlags = new Set([
    ...Object.keys(replacements),
    ...removedFlags
  ]);
  const next: string[] = [];
  for (let index = 0; index < source.length; index += 1) {
    const value = source[index]!;
    const exactFlag = replacedFlags.has(value) ? value : undefined;
    const equalsFlag = [...replacedFlags].find((flag) => value.startsWith(`${flag}=`));
    if (equalsFlag !== undefined) {
      continue;
    }
    if (exactFlag !== undefined) {
      if (source[index + 1] === undefined) {
        throw new Error(`Official campaign base manifest has a missing value for ${exactFlag}.`);
      }
      index += 1;
      continue;
    }
    next.push(value);
  }
  for (const [flag, value] of Object.entries(replacements)) {
    next.push(flag, value);
  }
  return next;
}

function assertNoTokenTurnCostCaps(manifest: TerminalBenchOfficialRunManifest): void {
  const assignments = [
    ...(manifest.agentKwargs ?? []),
    ...(manifest.agentEnv ?? []),
    ...(manifest.runnerEnv ?? []),
    ...(manifest.verifierEnv ?? [])
  ];
  for (const entry of assignments) {
    const key = assignmentKey(entry);
    if (capKey(key)) {
      throw new Error(`Official campaigns reject token, turn, or cost caps: ${key}`);
    }
  }
  for (const token of manifest.command) {
    const key = assignmentKey(token.replace(/^-+/, ""));
    if (capKey(key)) {
      throw new Error(`Official campaigns reject token, turn, or cost caps: ${key}`);
    }
  }
}

function capKey(key: string): boolean {
  const normalized = key.replace(/-/g, "_").toLowerCase();
  return [
    /(?:^|_)(?:max|limit|budget|cap)_(?:input|output|completion|total)?_?tokens?(?:$|_)/,
    /(?:^|_)(?:max|limit|budget|cap)_?turns?(?:$|_)/,
    /(?:^|_)(?:max|limit|budget|cap)_(?:usd|cost|spend)(?:$|_)/,
    /(?:^|_)(?:usd|cost|spend)_(?:max|limit|budget|cap)(?:$|_)/,
    /(?:^|_)(?:token|turn|cost|spend)_(?:limit|budget|cap)(?:$|_)/
  ].some((pattern) => pattern.test(normalized));
}

function assignmentKey(value: string): string {
  return value.slice(0, value.indexOf("=") >= 0 ? value.indexOf("=") : value.length).trim().replace(/^-+/, "").replace(/-/g, "_").toLowerCase();
}

function assignmentValue(value: string): string {
  const separator = value.indexOf("=");
  return separator < 0 ? "" : value.slice(separator + 1).trim();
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

function requiredIdentifier(value: string, label: string): string {
  const normalized = requiredText(value, label);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(normalized)) {
    throw new Error(`${label} must be a 1-128 character identifier using letters, numbers, dot, underscore, or dash.`);
  }
  return normalized;
}

function requiredText(value: string | undefined, label: string): string {
  const normalized = value?.trim();
  if (normalized === undefined || normalized.length === 0) {
    throw new Error(`${label} cannot be empty.`);
  }
  return normalized;
}

function optionalSha256(value: string | undefined, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(`${label} must be a lowercase SHA-256 hex digest.`);
  }
  return normalized;
}

function optionalIdentifier(value: string | undefined, label: string): string | undefined {
  return value === undefined ? undefined : requiredIdentifier(value, label);
}

function optionalScaleStage(value: TerminalBenchOfficialCampaignScaleStage | undefined): TerminalBenchOfficialCampaignScaleStage | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES.includes(value)) {
    throw new Error(`scaleStage must be one of ${scaleStageList()}.`);
  }
  return value;
}

function assertScaleStageLineage(input: {
  readonly scaleStage: TerminalBenchOfficialCampaignScaleStage | undefined;
  readonly totalTrials: number;
  readonly expectedAgentParityFingerprint: string | undefined;
  readonly previousCampaignReceiptId: string | undefined;
  readonly exactParityProofId: string | undefined;
}): void {
  if (input.scaleStage === undefined) {
    if (input.previousCampaignReceiptId !== undefined || input.exactParityProofId !== undefined) {
      throw new Error(`Campaign lineage fields require an explicit ${scaleStageList()} scaleStage.`);
    }
    return;
  }
  if (input.totalTrials !== input.scaleStage) {
    throw new Error(`Scale stage ${input.scaleStage} requires exactly ${input.scaleStage} trials.`);
  }
  if (input.expectedAgentParityFingerprint === undefined || input.exactParityProofId === undefined) {
    throw new Error("Scale stages require an exact alpha-parity proof and fingerprint.");
  }
  if (input.scaleStage === 1 && input.previousCampaignReceiptId !== undefined) {
    throw new Error("The 1-trial scale stage cannot reference a previous campaign receipt.");
  }
  if (input.scaleStage !== 1 && input.previousCampaignReceiptId === undefined) {
    throw new Error(`Scale stage ${input.scaleStage} requires a previous campaign receipt.`);
  }
}

function assertCampaignManifestShape(raw: Record<string, unknown>, label: string): void {
  if (
    (raw.runner !== "harbor" && raw.runner !== "tb") ||
    !nonEmptyString(raw.id) ||
    !nonEmptyString(raw.executable) ||
    !nonEmptyString(raw.launchCwd) ||
    !canonicalAbsolutePath(raw.launchCwd) ||
    !sha256(raw.launcherExecutableSha256) ||
    !isStringArray(raw.command) ||
    !isStringArray(raw.args) ||
    !isStringArray(raw.taskIds) ||
    !isRecord(raw.integrity) ||
    !isRecord(raw.verifierIsolation) ||
    (raw.agentKwargs !== undefined && !isStringArray(raw.agentKwargs)) ||
    (raw.agentEnv !== undefined && !isStringArray(raw.agentEnv)) ||
    (raw.runnerEnv !== undefined && !isStringArray(raw.runnerEnv)) ||
    (raw.verifierEnv !== undefined && !isStringArray(raw.verifierEnv))
  ) {
    throw new Error(`Official campaign plan has an invalid base manifest: ${label}`);
  }
}

function assertBoundCampaignLaunchIdentity(manifest: TerminalBenchOfficialRunManifest): void {
  if (
    !canonicalAbsolutePath(manifest.launchCwd ?? "") ||
    !canonicalAbsolutePath(manifest.executable) ||
    !sha256(manifest.launcherExecutableSha256)
  ) {
    throw new Error("Official campaign manifest must bind a canonical launch cwd and launcher executable SHA-256 digest.");
  }
}

function requiredSha256(value: string | undefined, label: string): string {
  if (!sha256(value)) {
    throw new Error(`${label} must be a lowercase SHA-256 digest.`);
  }
  return value;
}

function stringValue(value: unknown, field: string, label: string): string {
  if (!nonEmptyString(value)) {
    throw new Error(`Official campaign plan field ${field} must be a non-empty string: ${label}`);
  }
  return value;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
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

function safeRoutingIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value === value.trim() &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}

function boundedPositiveInteger(value: number, label: string, maximum: number): number {
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${label} must be an integer between 1 and ${maximum}.`);
  }
  return value;
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "campaign";
}

function scaleStageList(): string {
  return TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES.join(", ");
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value)
    ? value
    : `'${value.replaceAll("'", "'\\''")}'`;
}
