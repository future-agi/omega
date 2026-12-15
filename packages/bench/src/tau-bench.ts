import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { nowIso, type EvalSuiteResult, type JsonObject } from "@omega/core";

export const OMEGA_TAU_BENCH_REFERENCE_MANIFEST_PROTOCOL = "omega-tau-bench-reference-run-manifest/v0" as const;
export const OMEGA_TAU_BENCH_REFERENCE_EVIDENCE_PROTOCOL = "omega-tau-bench-reference-run-evidence/v0" as const;
export const OMEGA_TAU_BENCH_REFERENCE_SOURCE_URL = "https://github.com/sierra-research/tau2-bench" as const;
export const OMEGA_TAU_BENCH_REFERENCE_SOURCE_COMMIT = "1746a25" as const;

export const TAU_BENCH_CORE_DOMAINS = ["retail", "airline", "telecom"] as const;

/** tau2's own baseline agent: the default `agent`. Runs tau2's LLM agent, not Omega. */
export const TAU_BENCH_BUILTIN_AGENT = "llm_agent" as const;
/** The `agent` value that runs Omega instead of a tau2 agent implementation. */
export const TAU_BENCH_OMEGA_AGENT = "omega" as const;
/** The CLI flag that switches a plan to the Omega route. */
export const TAU_BENCH_OMEGA_AGENT_FLAG = "--agent omega" as const;
/** The manifest's `agentLabel` for tau2's built-in baseline agent. */ export const TAU_BENCH_BUILTIN_AGENT_LABEL = "tau2 built-in baseline agent (not Omega)" as const;
/** The manifest's `agentLabel` for the Omega route. */ export const TAU_BENCH_OMEGA_AGENT_LABEL = "Omega agent (Omega CLI driving tau2's telecom environment, tools and evaluator)" as const;
/** Domains the Omega route covers: the tau2 bridge drives telecom tasks. */
export const TAU_BENCH_OMEGA_DOMAINS = ["telecom"] as const;
/** The Omega route's runner, relative to the root of a git checkout of omega (not shipped in the npm package). */
export const TAU_BENCH_OMEGA_RUNNER = "bench/harnesses/tui-real-simulation/pty-harness/tau2-omega-run.mjs" as const;
/** Where the Omega route expects the tau2-bench source checkout by default, relative to the omega checkout. */
export const TAU_BENCH_OMEGA_DEFAULT_TAU2_CHECKOUT = "research/repos/tau2-bench" as const;

/** Which agent a plan runs: Omega, tau2's built-in baseline, or another tau2 agent implementation. */
export type TauBenchAgentRoute = "omega" | "tau2-builtin" | "tau2-custom";
export const TAU_BENCH_DOMAINS = ["mock", "airline", "retail", "telecom", "banking_knowledge"] as const;

export type TauBenchCoreDomainName = (typeof TAU_BENCH_CORE_DOMAINS)[number];
export type TauBenchDomainName = (typeof TAU_BENCH_DOMAINS)[number];
export type TauBenchModality = "text" | "voice" | "unknown";
export type TauBenchEvidenceSourceKind = "tau-results" | "leaderboard-submission" | "mixed";

export interface TauBenchReferenceSourceRepository {
  readonly url: string;
  readonly commit?: string;
}

export interface TauBenchReferenceRunManifestOptions {
  readonly domains?: readonly TauBenchDomainName[];
  readonly agentLlm: string;
  readonly userLlm: string;
  readonly agent?: string;
  readonly user?: string;
  readonly numTrials?: number;
  readonly numTasks?: number;
  readonly taskIds?: readonly string[];
  readonly taskSplitName?: string;
  readonly taskSetName?: string;
  readonly maxSteps?: number;
  readonly maxErrors?: number;
  readonly maxConcurrency?: number;
  readonly seed?: number;
  readonly timeoutSeconds?: number;
  readonly saveToPrefix?: string;
  readonly tauExecutable?: string;
  readonly workingDirectory?: string;
  readonly env?: readonly string[];
  readonly extraArgs?: readonly string[];
  readonly retrievalConfig?: string;
  readonly audioNative?: boolean;
  readonly audioNativeProvider?: string;
  readonly audioNativeModel?: string;
  readonly speechComplexity?: string;
  readonly sourceRepository?: TauBenchReferenceSourceRepository;
  readonly datasetVersion?: string;
  /** Omega route only: the tau2-bench source checkout at the pinned commit (default research/repos/tau2-bench). */
  readonly tau2Checkout?: string;
}

export interface TauBenchReferenceRunManifest {
  readonly protocol: typeof OMEGA_TAU_BENCH_REFERENCE_MANIFEST_PROTOCOL;
  readonly id: string;
  readonly createdAt: string;
  readonly domains: readonly TauBenchDomainName[];
  readonly modality: TauBenchModality;
  readonly agentLlm: string;
  readonly userLlm: string;
  readonly agent: string;
  /** Which agent runs: `omega`, `tau2-builtin` (tau2's `llm_agent`) or `tau2-custom`. */
  readonly agentRoute: TauBenchAgentRoute;
  /** Plain-language name of the agent that runs, e.g. "tau2 built-in baseline agent (not Omega)". */
  readonly agentLabel: string;
  /** Set when the plan does not run Omega: the flag that runs Omega instead. */
  readonly omegaAgentFlag?: string;
  readonly user: string;
  readonly numTrials: number;
  readonly passK: readonly number[];
  readonly executable: string;
  readonly workingDirectory?: string;
  readonly env: readonly string[];
  readonly commands: readonly TauBenchDomainRunCommand[];
  readonly sourceRepository: TauBenchReferenceSourceRepository;
  readonly datasetVersion?: string;
  readonly integrity: TauBenchReferenceRunIntegrity;
}

export interface TauBenchDomainRunCommand {
  readonly domain: TauBenchDomainName;
  readonly command: readonly string[];
  readonly saveTo?: string;
  readonly expectedResultsPath?: string;
}

export interface TauBenchReferenceRunIntegrity {
  readonly sourceReference: string;
  readonly benchmarkPrivate: true;
  readonly requiresExternalRunner: true;
  readonly requiresModelCredentials: true;
  readonly commandIsDryPlan: true;
  readonly allCoreDomainsIncluded: boolean;
  readonly leaderboardComparableCandidate: boolean;
  readonly repeatedTrialsRequired: true;
  readonly passKRequired: true;
  readonly antiLeakNotes: readonly string[];
}

export interface TauBenchReferenceRunImportOptions {
  readonly paths?: readonly string[];
  readonly manifest?: TauBenchReferenceRunManifest;
  readonly sourceRepository?: TauBenchReferenceSourceRepository;
  readonly datasetVersion?: string;
}

export interface TauBenchArtifactRef {
  readonly kind: "results" | "simulation" | "submission";
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly redacted: true;
}

export interface TauBenchTrialEvidence {
  readonly domain: string;
  readonly taskIdSha256: string;
  readonly trial?: number;
  readonly reward?: number;
  readonly success: boolean;
  readonly terminationReason?: string;
  readonly infrastructureError: boolean;
  readonly agentCost?: number;
  readonly userCost?: number;
  readonly durationSeconds?: number;
}

export interface TauBenchDomainEvidence {
  readonly domain: string;
  readonly modality: TauBenchModality;
  readonly retrievalConfig?: string;
  readonly resultPath?: string;
  readonly sourceKind: TauBenchEvidenceSourceKind;
  readonly agentLlm?: string;
  readonly userLlm?: string;
  readonly gitCommit?: string;
  readonly numTrials?: number;
  readonly taskCount: number;
  readonly totalSimulations: number;
  readonly evaluatedSimulations: number;
  readonly resolvedTrials: number;
  readonly unresolvedTrials: number;
  readonly infrastructureErrors: number;
  readonly successRate: number;
  readonly averageReward: number;
  readonly passAtK: Readonly<Record<string, number | null>>;
  readonly averageAgentCost?: number;
  readonly averageUserCost?: number;
  readonly terminationReasonCounts: Readonly<Record<string, number>>;
  readonly artifactRefs: readonly TauBenchArtifactRef[];
}

export interface TauBenchReferenceRunSummary {
  readonly sourceKind: TauBenchEvidenceSourceKind;
  readonly domains: readonly string[];
  readonly modality: TauBenchModality;
  readonly domainCount: number;
  readonly coreDomainCoverage: Readonly<Record<TauBenchCoreDomainName, boolean>>;
  readonly allCoreDomainsPresent: boolean;
  readonly datasetVersion?: string;
  readonly agentLlm?: string;
  readonly userLlm?: string;
  readonly consistentModelConfig: boolean;
  readonly taskCount: number;
  readonly totalSimulations: number;
  readonly evaluatedSimulations: number;
  readonly resolvedTrials: number;
  readonly unresolvedTrials: number;
  readonly infrastructureErrors: number;
  readonly successRate: number;
  readonly averageReward: number;
  readonly passAtK: Readonly<Record<string, number | null>>;
  readonly averageAgentCost?: number;
  readonly averageUserCost?: number;
  readonly terminationReasonCounts: Readonly<Record<string, number>>;
  readonly benchmarkPrivate: true;
}

export interface TauBenchReferenceRunEvidence {
  readonly protocol: typeof OMEGA_TAU_BENCH_REFERENCE_EVIDENCE_PROTOCOL;
  readonly id: string;
  readonly importedAt: string;
  readonly paths: readonly string[];
  readonly manifest?: TauBenchReferenceRunManifest;
  readonly sourceRepository: TauBenchReferenceSourceRepository;
  readonly datasetVersion?: string;
  readonly summary: TauBenchReferenceRunSummary;
  readonly domains: readonly TauBenchDomainEvidence[];
  readonly trials: readonly TauBenchTrialEvidence[];
  readonly integrity: {
    readonly benchmarkPrivate: true;
    readonly taskContentRedacted: true;
    readonly privateInputsRedacted: true;
    readonly transcriptsRedacted: true;
    readonly rawMessagesImported: false;
    readonly rawTicksImported: false;
    readonly resultArtifactsHashed: true;
    readonly consistentModelConfig: boolean;
    readonly integrityViolations: number;
    readonly antiLeakNotes: readonly string[];
  };
}

export interface TauBenchReferenceGateOptions {
  readonly id?: string;
  readonly name?: string;
  readonly minSuccessRate?: number;
  readonly minAverageReward?: number;
  readonly minPassAtK?: Readonly<Record<string, number>>;
  readonly minTrials?: number;
  readonly minEvaluatedSimulations?: number;
  readonly maxUnresolvedTrials?: number;
  readonly maxInfrastructureErrors?: number;
  readonly requiredDomains?: readonly string[];
  readonly requireCoreDomains?: boolean;
  readonly requireDatasetPinned?: boolean;
  readonly requireConsistentModelConfig?: boolean;
  readonly maxIntegrityViolations?: number;
  readonly metadata?: JsonObject;
}

export interface TauBenchReferenceGateResult {
  readonly evalResult: EvalSuiteResult;
  readonly evidenceId: string;
  readonly passed: boolean;
  readonly reasons: readonly string[];
  readonly thresholds: {
    readonly minSuccessRate: number;
    readonly minAverageReward?: number;
    readonly minPassAtK: Readonly<Record<string, number>>;
    readonly minTrials?: number;
    readonly minEvaluatedSimulations?: number;
    readonly maxUnresolvedTrials?: number;
    readonly maxInfrastructureErrors: number;
    readonly requiredDomains: readonly string[];
    readonly requireCoreDomains: boolean;
    readonly requireDatasetPinned: boolean;
    readonly requireConsistentModelConfig: boolean;
    readonly maxIntegrityViolations: number;
  };
}

interface LoadedTauResults {
  readonly path: string;
  readonly resultArtifact: TauBenchArtifactRef;
  readonly simulationArtifacts: readonly TauBenchArtifactRef[];
  readonly raw: JsonObject;
  readonly simulations: readonly JsonObject[];
}

export function createTauBenchReferenceRunManifest(
  options: TauBenchReferenceRunManifestOptions
): TauBenchReferenceRunManifest {
  const agent = nonEmptyText(options.agent ?? TAU_BENCH_BUILTIN_AGENT, "agent");
  if (agent === TAU_BENCH_OMEGA_AGENT) {
    return createTauBenchOmegaRunManifest(options);
  }
  if (options.tau2Checkout !== undefined) {
    throw new Error(`tau2Checkout applies only to the Omega route (${TAU_BENCH_OMEGA_AGENT_FLAG}).`);
  }
  const domains = uniqueTextList(options.domains ?? TAU_BENCH_CORE_DOMAINS, "domains").map(tauDomainFromText);
  const executable = nonEmptyText(options.tauExecutable ?? "tau2", "tauExecutable");
  const agentLlm = nonEmptyText(options.agentLlm, "agentLlm");
  const userLlm = nonEmptyText(options.userLlm, "userLlm");
  const user = nonEmptyText(options.user ?? "user_simulator", "user");
  const numTrials = positiveInteger(options.numTrials ?? 4, "numTrials");
  const env = uniqueTextList(options.env ?? [], "env");
  const extraArgs = textList(options.extraArgs ?? [], "extraArgs");
  const passK = Array.from({ length: Math.min(4, numTrials) }, (_, index) => index + 1);
  const modality: TauBenchModality = options.audioNative === true ? "voice" : "text";
  const commands = domains.map((domain) => tauDomainCommand(domain, {
    executable,
    agentLlm,
    userLlm,
    agent,
    user,
    numTrials,
    ...(options.numTasks !== undefined ? { numTasks: positiveInteger(options.numTasks, "numTasks") } : {}),
    taskIds: textList(options.taskIds ?? [], "taskIds"),
    taskSplitName: options.taskSplitName ?? "base",
    ...(options.taskSetName !== undefined ? { taskSetName: nonEmptyText(options.taskSetName, "taskSetName") } : {}),
    ...(options.maxSteps !== undefined ? { maxSteps: positiveInteger(options.maxSteps, "maxSteps") } : {}),
    ...(options.maxErrors !== undefined ? { maxErrors: positiveInteger(options.maxErrors, "maxErrors") } : {}),
    ...(options.maxConcurrency !== undefined ? { maxConcurrency: positiveInteger(options.maxConcurrency, "maxConcurrency") } : {}),
    ...(options.seed !== undefined ? { seed: integer(options.seed, "seed") } : {}),
    ...(options.timeoutSeconds !== undefined ? { timeoutSeconds: positiveNumber(options.timeoutSeconds, "timeoutSeconds") } : {}),
    ...(options.saveToPrefix !== undefined ? { saveToPrefix: nonEmptyText(options.saveToPrefix, "saveToPrefix") } : {}),
    ...(options.retrievalConfig !== undefined ? { retrievalConfig: nonEmptyText(options.retrievalConfig, "retrievalConfig") } : {}),
    audioNative: options.audioNative === true,
    ...(options.audioNativeProvider !== undefined ? { audioNativeProvider: nonEmptyText(options.audioNativeProvider, "audioNativeProvider") } : {}),
    ...(options.audioNativeModel !== undefined ? { audioNativeModel: nonEmptyText(options.audioNativeModel, "audioNativeModel") } : {}),
    ...(options.speechComplexity !== undefined ? { speechComplexity: nonEmptyText(options.speechComplexity, "speechComplexity") } : {}),
    extraArgs
  }));
  const sourceRepository = options.sourceRepository ?? {
    url: OMEGA_TAU_BENCH_REFERENCE_SOURCE_URL,
    commit: OMEGA_TAU_BENCH_REFERENCE_SOURCE_COMMIT
  };
  const allCoreDomainsIncluded = TAU_BENCH_CORE_DOMAINS.every((domain) => domains.includes(domain));
  const leaderboardComparableCandidate = allCoreDomainsIncluded &&
    numTrials >= 4 &&
    options.audioNative !== true &&
    options.numTasks === undefined &&
    (options.taskIds ?? []).length === 0;
  const id = `tau_ref_manifest_${hashStrings([
    ...commands.flatMap((command) => command.command),
    sourceRepository.url,
    sourceRepository.commit ?? "",
    options.datasetVersion ?? ""
  ]).slice(0, 16)}`;

  return {
    protocol: OMEGA_TAU_BENCH_REFERENCE_MANIFEST_PROTOCOL,
    id,
    createdAt: nowIso(),
    domains,
    modality,
    agentLlm,
    userLlm,
    agent,
    agentRoute: agent === TAU_BENCH_BUILTIN_AGENT ? "tau2-builtin" : "tau2-custom",
    agentLabel: agent === TAU_BENCH_BUILTIN_AGENT ? TAU_BENCH_BUILTIN_AGENT_LABEL : `tau2 agent "${agent}" (not Omega)`,
    omegaAgentFlag: TAU_BENCH_OMEGA_AGENT_FLAG,
    user,
    numTrials,
    passK,
    executable,
    ...(options.workingDirectory !== undefined ? { workingDirectory: path.resolve(options.workingDirectory) } : {}),
    env,
    commands,
    sourceRepository,
    ...(options.datasetVersion !== undefined ? { datasetVersion: options.datasetVersion } : {}),
    integrity: {
      sourceReference: `${sourceRepository.url}${sourceRepository.commit !== undefined ? `@${sourceRepository.commit}` : ""}`,
      benchmarkPrivate: true,
      requiresExternalRunner: true,
      requiresModelCredentials: true,
      commandIsDryPlan: true,
      allCoreDomainsIncluded,
      leaderboardComparableCandidate,
      repeatedTrialsRequired: true,
      passKRequired: true,
      antiLeakNotes: [
        "Tau-bench leaderboard evidence requires repeated trials; single-run pass^1 is not enough for Omega's reliability claim.",
        "Do not train on graded tau-bench trajectories or copy raw messages/ticks into public release evidence.",
        "Text, voice, and knowledge domains have different comparability constraints; this manifest only plans runner commands."
      ]
    }
  };
}

/**
 * The Omega route (`agent: "omega"`): plans one `node tau2-omega-run.mjs` command per domain, which drives
 * the Omega CLI through tau2's own telecom environment, tools and evaluator (the tau2 bridge). Runs from a
 * git checkout of omega with a tau2-bench source install at the pinned commit; nothing runs here.
 */
function createTauBenchOmegaRunManifest(options: TauBenchReferenceRunManifestOptions): TauBenchReferenceRunManifest {
  const unsupported = [
    options.tauExecutable !== undefined ? "tauExecutable (--tau)" : undefined,
    options.user !== undefined && options.user !== "user_simulator" ? "user (--user)" : undefined,
    options.taskSetName !== undefined ? "taskSetName" : undefined,
    options.maxSteps !== undefined ? "maxSteps" : undefined,
    options.maxErrors !== undefined ? "maxErrors" : undefined,
    options.maxConcurrency !== undefined ? "maxConcurrency" : undefined,
    options.seed !== undefined ? "seed" : undefined,
    options.timeoutSeconds !== undefined ? "timeoutSeconds" : undefined,
    options.retrievalConfig !== undefined ? "retrievalConfig" : undefined,
    options.audioNative === true ? "audioNative" : undefined,
    options.audioNativeProvider !== undefined ? "audioNativeProvider" : undefined,
    options.audioNativeModel !== undefined ? "audioNativeModel" : undefined,
    options.speechComplexity !== undefined ? "speechComplexity" : undefined
  ].filter((name): name is string => name !== undefined);
  if (unsupported.length > 0) {
    throw new Error(`The Omega tau2 route (${TAU_BENCH_OMEGA_AGENT_FLAG}) does not take ${unsupported.join(", ")}.`);
  }
  const domains = uniqueTextList(options.domains ?? TAU_BENCH_OMEGA_DOMAINS, "domains").map(tauDomainFromText);
  const outside = domains.filter((domain) => !(TAU_BENCH_OMEGA_DOMAINS as readonly string[]).includes(domain));
  if (outside.length > 0) {
    throw new Error(
      `The Omega tau2 route (${TAU_BENCH_OMEGA_AGENT_FLAG}) covers the ${TAU_BENCH_OMEGA_DOMAINS.join(", ")} domain only; ` +
      `${outside.join(", ")} would run tau2's built-in baseline agent. Drop those domains or the flag.`
    );
  }
  const agentLlm = nonEmptyText(options.agentLlm, "agentLlm");
  const userLlm = nonEmptyText(options.userLlm, "userLlm");
  const numTrials = positiveInteger(options.numTrials ?? 4, "numTrials");
  const taskSplitName = options.taskSplitName ?? "base";
  if (taskSplitName !== "base") {
    throw new Error(`The Omega tau2 route (${TAU_BENCH_OMEGA_AGENT_FLAG}) runs the pinned telecom "base" split only.`);
  }
  const tau2Checkout = nonEmptyText(options.tau2Checkout ?? TAU_BENCH_OMEGA_DEFAULT_TAU2_CHECKOUT, "tau2Checkout");
  const env = uniqueTextList(options.env ?? [], "env");
  const extraArgs = textList(options.extraArgs ?? [], "extraArgs");
  const taskIds = textList(options.taskIds ?? [], "taskIds");
  const passK = Array.from({ length: Math.min(4, numTrials) }, (_, index) => index + 1);
  const commands = domains.map((domain): TauBenchDomainRunCommand => {
    const label = options.saveToPrefix !== undefined ? `${nonEmptyText(options.saveToPrefix, "saveToPrefix")}_${domain}` : `tau_omega_${domain}`;
    const command = [
      "node",
      TAU_BENCH_OMEGA_RUNNER,
      "--tau2-checkout",
      tau2Checkout,
      "--agent-llm",
      agentLlm,
      "--user-llm",
      userLlm,
      "--num-trials",
      String(numTrials),
      "--task-split-name",
      taskSplitName
    ];
    appendOption(command, "--num-tasks", options.numTasks !== undefined ? positiveInteger(options.numTasks, "numTasks") : undefined);
    if (taskIds.length > 0) {
      command.push("--task-ids", ...taskIds);
    }
    command.push("--label", label);
    if (extraArgs.length > 0) {
      command.push("--", ...extraArgs);
    }
    return { domain, command };
  });
  const sourceRepository = options.sourceRepository ?? {
    url: OMEGA_TAU_BENCH_REFERENCE_SOURCE_URL,
    commit: OMEGA_TAU_BENCH_REFERENCE_SOURCE_COMMIT
  };
  const id = `tau_ref_manifest_${hashStrings([
    ...commands.flatMap((command) => command.command),
    sourceRepository.url,
    sourceRepository.commit ?? "",
    options.datasetVersion ?? ""
  ]).slice(0, 16)}`;
  return {
    protocol: OMEGA_TAU_BENCH_REFERENCE_MANIFEST_PROTOCOL,
    id,
    createdAt: nowIso(),
    domains,
    modality: "text",
    agentLlm,
    userLlm,
    agent: TAU_BENCH_OMEGA_AGENT,
    agentRoute: "omega",
    agentLabel: TAU_BENCH_OMEGA_AGENT_LABEL,
    user: "user_simulator",
    numTrials,
    passK,
    executable: "node",
    ...(options.workingDirectory !== undefined ? { workingDirectory: path.resolve(options.workingDirectory) } : {}),
    env,
    commands,
    sourceRepository,
    ...(options.datasetVersion !== undefined ? { datasetVersion: options.datasetVersion } : {}),
    integrity: {
      sourceReference: `${sourceRepository.url}${sourceRepository.commit !== undefined ? `@${sourceRepository.commit}` : ""}`,
      benchmarkPrivate: true,
      requiresExternalRunner: true,
      requiresModelCredentials: true,
      commandIsDryPlan: true,
      allCoreDomainsIncluded: false,
      leaderboardComparableCandidate: false,
      repeatedTrialsRequired: true,
      passKRequired: true,
      antiLeakNotes: [
        "Tau-bench leaderboard evidence requires repeated trials; single-run pass^1 is not enough for Omega's reliability claim.",
        "Do not train on graded tau-bench trajectories or copy raw messages/ticks into public release evidence.",
        `The Omega route runs from a git checkout of omega (${TAU_BENCH_OMEGA_RUNNER} is not in the npm package) with a tau2-bench source install at ${OMEGA_TAU_BENCH_REFERENCE_SOURCE_COMMIT}; it covers the telecom domain only, so it is not a leaderboard candidate.`
      ]
    }
  };
}

export async function importTauBenchReferenceRunEvidence(
  options: TauBenchReferenceRunImportOptions
): Promise<TauBenchReferenceRunEvidence> {
  const inputPaths = uniqueTextList(options.paths ?? [], "paths");
  if (inputPaths.length === 0) {
    throw new Error("Tau-bench import requires at least one results directory, results.json, or submission.json path.");
  }
  const sourceRepository = options.sourceRepository ?? options.manifest?.sourceRepository ?? {
    url: OMEGA_TAU_BENCH_REFERENCE_SOURCE_URL,
    commit: OMEGA_TAU_BENCH_REFERENCE_SOURCE_COMMIT
  };
  const parsed = await Promise.all(inputPaths.map(readTauBenchPath));
  const domainEvidence = parsed.flatMap((item) => item);
  const trials = domainEvidence.flatMap((domain) => trialEvidenceByDomain.get(domain) ?? []);
  const summary = summarizeTauEvidence(domainEvidence, trials, options.datasetVersion ?? options.manifest?.datasetVersion);
  const integrityViolations = tauIntegrityViolations(summary);
  const id = `tau_ref_evidence_${hashStrings([
    ...inputPaths.map((item) => path.resolve(item)),
    JSON.stringify(summary),
    sourceRepository.url,
    sourceRepository.commit ?? ""
  ]).slice(0, 16)}`;
  return {
    protocol: OMEGA_TAU_BENCH_REFERENCE_EVIDENCE_PROTOCOL,
    id,
    importedAt: nowIso(),
    paths: inputPaths.map((item) => path.resolve(item)),
    ...(options.manifest !== undefined ? { manifest: options.manifest } : {}),
    sourceRepository,
    ...(summary.datasetVersion !== undefined ? { datasetVersion: summary.datasetVersion } : {}),
    summary,
    domains: domainEvidence,
    trials,
    integrity: {
      benchmarkPrivate: true,
      taskContentRedacted: true,
      privateInputsRedacted: true,
      transcriptsRedacted: true,
      rawMessagesImported: false,
      rawTicksImported: false,
      resultArtifactsHashed: true,
      consistentModelConfig: summary.consistentModelConfig,
      integrityViolations,
      antiLeakNotes: [
        "Imported evidence stores result and simulation file hashes but not raw messages, ticks, or task content.",
        "Pass^k is computed from redacted per-task success counts or imported from leaderboard submission metrics.",
        "Keep tau-bench evidence benchmark-private until trajectory retention, contamination, and submission policy are reviewed."
      ]
    }
  };
}

export function createTauBenchReferenceGateResult(
  evidence: TauBenchReferenceRunEvidence,
  options: TauBenchReferenceGateOptions = {}
): TauBenchReferenceGateResult {
  const minSuccessRate = boundedNumber(options.minSuccessRate ?? 0, "minSuccessRate", 0, 1);
  const minAverageReward = options.minAverageReward !== undefined
    ? boundedNumber(options.minAverageReward, "minAverageReward", 0, 1)
    : undefined;
  const minPassAtK = boundedPassAtK(options.minPassAtK ?? {});
  const minTrials = optionalPositiveInteger(options.minTrials, "minTrials");
  const minEvaluatedSimulations = optionalPositiveInteger(options.minEvaluatedSimulations, "minEvaluatedSimulations");
  const maxUnresolvedTrials = optionalNonNegativeInteger(options.maxUnresolvedTrials, "maxUnresolvedTrials");
  const maxInfrastructureErrors = optionalNonNegativeInteger(options.maxInfrastructureErrors ?? 0, "maxInfrastructureErrors")!;
  const requiredDomains = uniqueTextList(options.requiredDomains ?? [], "requiredDomains");
  const requireCoreDomains = options.requireCoreDomains === true;
  const requireDatasetPinned = options.requireDatasetPinned === true;
  const requireConsistentModelConfig = options.requireConsistentModelConfig === true;
  const maxIntegrityViolations = optionalNonNegativeInteger(options.maxIntegrityViolations ?? 0, "maxIntegrityViolations")!;
  const thresholds: TauBenchReferenceGateResult["thresholds"] = {
    minSuccessRate,
    ...(minAverageReward !== undefined ? { minAverageReward } : {}),
    minPassAtK,
    ...(minTrials !== undefined ? { minTrials } : {}),
    ...(minEvaluatedSimulations !== undefined ? { minEvaluatedSimulations } : {}),
    ...(maxUnresolvedTrials !== undefined ? { maxUnresolvedTrials } : {}),
    maxInfrastructureErrors,
    requiredDomains,
    requireCoreDomains,
    requireDatasetPinned,
    requireConsistentModelConfig,
    maxIntegrityViolations
  };
  const reasons = tauGateReasons(evidence, thresholds);
  const passed = reasons.length === 0;
  const score = firstNumber(evidence.summary.passAtK["4"], evidence.summary.passAtK["1"], evidence.summary.successRate);
  const evalResult: EvalSuiteResult = {
    id: options.id ?? `tau-bench-reference-${evidence.id}`,
    name: options.name ?? "Tau-bench reference gate",
    passed,
    score,
    passedCases: evidence.summary.resolvedTrials,
    failedCases: evidence.summary.unresolvedTrials + evidence.summary.infrastructureErrors,
    caseResults: [],
    metadata: compact({
      ...(options.metadata ?? {}),
      source: "tau-bench-reference",
      benchmark: "tau-bench",
      benchmarkId: "tau-bench",
      datasetName: "tau-bench",
      datasetVersion: evidence.summary.datasetVersion,
      evidenceId: evidence.id,
      domains: evidence.summary.domains,
      modality: evidence.summary.modality,
      sourceKind: evidence.summary.sourceKind,
      benchmarkPrivate: evidence.summary.benchmarkPrivate,
      taskContentRedacted: evidence.integrity.taskContentRedacted,
      privateInputsRedacted: evidence.integrity.privateInputsRedacted,
      transcriptsRedacted: evidence.integrity.transcriptsRedacted,
      totalTrials: evidence.summary.totalSimulations,
      evaluatedSimulations: evidence.summary.evaluatedSimulations,
      resolvedTrials: evidence.summary.resolvedTrials,
      unresolvedTrials: evidence.summary.unresolvedTrials,
      infrastructureErrors: evidence.summary.infrastructureErrors,
      successRate: evidence.summary.successRate,
      averageReward: evidence.summary.averageReward,
      passAtK: evidence.summary.passAtK,
      averageAgentCost: evidence.summary.averageAgentCost,
      averageUserCost: evidence.summary.averageUserCost,
      allCoreDomainsPresent: evidence.summary.allCoreDomainsPresent,
      coreDomainCoverage: evidence.summary.coreDomainCoverage,
      consistentModelConfig: evidence.summary.consistentModelConfig,
      integrityViolations: evidence.integrity.integrityViolations,
      thresholds,
      failureReasons: reasons
    })
  };
  return {
    evalResult,
    evidenceId: evidence.id,
    passed,
    reasons,
    thresholds
  };
}

interface TauCommandOptions {
  readonly executable: string;
  readonly agentLlm: string;
  readonly userLlm: string;
  readonly agent: string;
  readonly user: string;
  readonly numTrials: number;
  readonly numTasks?: number;
  readonly taskIds: readonly string[];
  readonly taskSplitName: string;
  readonly taskSetName?: string;
  readonly maxSteps?: number;
  readonly maxErrors?: number;
  readonly maxConcurrency?: number;
  readonly seed?: number;
  readonly timeoutSeconds?: number;
  readonly saveToPrefix?: string;
  readonly retrievalConfig?: string;
  readonly audioNative: boolean;
  readonly audioNativeProvider?: string;
  readonly audioNativeModel?: string;
  readonly speechComplexity?: string;
  readonly extraArgs: readonly string[];
}

const trialEvidenceByDomain = new WeakMap<TauBenchDomainEvidence, readonly TauBenchTrialEvidence[]>();

function tauDomainCommand(domain: TauBenchDomainName, options: TauCommandOptions): TauBenchDomainRunCommand {
  const saveTo = options.saveToPrefix !== undefined ? `${options.saveToPrefix}_${domain}` : undefined;
  const command = [
    options.executable,
    "run",
    "--domain",
    domain,
    "--agent",
    options.agent,
    "--agent-llm",
    options.agentLlm,
    "--user",
    options.user,
    "--user-llm",
    options.userLlm,
    "--num-trials",
    String(options.numTrials),
    "--task-split-name",
    options.taskSplitName
  ];
  appendOption(command, "--task-set-name", options.taskSetName);
  appendOption(command, "--num-tasks", options.numTasks);
  if (options.taskIds.length > 0) {
    command.push("--task-ids", ...options.taskIds);
  }
  appendOption(command, "--max-steps", options.maxSteps);
  appendOption(command, "--max-errors", options.maxErrors);
  appendOption(command, "--max-concurrency", options.maxConcurrency);
  appendOption(command, "--seed", options.seed);
  appendOption(command, "--timeout", options.timeoutSeconds);
  appendOption(command, "--save-to", saveTo);
  if (domain === "banking_knowledge") {
    appendOption(command, "--retrieval-config", options.retrievalConfig);
  }
  if (options.audioNative) {
    command.push("--audio-native");
    appendOption(command, "--audio-native-provider", options.audioNativeProvider);
    appendOption(command, "--audio-native-model", options.audioNativeModel);
    appendOption(command, "--speech-complexity", options.speechComplexity);
  }
  command.push(...options.extraArgs);
  return {
    domain,
    command,
    ...(saveTo !== undefined ? { saveTo, expectedResultsPath: path.join("data", "simulations", saveTo, "results.json") } : {})
  };
}

async function readTauBenchPath(inputPath: string): Promise<TauBenchDomainEvidence[]> {
  const resolved = path.resolve(inputPath);
  const raw = parseJsonObject(await readFile(resolveResultsJsonPath(resolved), "utf8"), resolved);
  if (isSubmissionJson(raw)) {
    const artifact = await artifactRef(resolveResultsJsonPath(resolved), "submission");
    return parseTauSubmission(raw, artifact, resolved);
  }
  const loaded = await loadTauResults(resolved);
  const domain = parseTauResultsDomain(loaded);
  trialEvidenceByDomain.set(domain, domainTrialsFromLoadedResults(loaded));
  return [domain];
}

async function loadTauResults(inputPath: string): Promise<LoadedTauResults> {
  const resultsPath = resolveResultsJsonPath(inputPath);
  const raw = parseJsonObject(await readFile(resultsPath, "utf8"), resultsPath);
  const simulations = await readTauSimulations(inputPath, raw);
  const simulationArtifacts = await simulationArtifactRefs(inputPath);
  return {
    path: resultsPath,
    resultArtifact: await artifactRef(resultsPath, "results"),
    simulationArtifacts,
    raw,
    simulations
  };
}

function parseTauResultsDomain(loaded: LoadedTauResults): TauBenchDomainEvidence {
  const info = asJsonObject(loaded.raw.info, "results.info");
  const domain = jsonString(asJsonObject(info.environment_info, "results.info.environment_info"), "domain_name") ??
    jsonString(info, "domain") ??
    "unknown";
  const modality: TauBenchModality = info.audio_native_config !== undefined && info.audio_native_config !== null ? "voice" : "text";
  const trials = domainTrialsFromLoadedResults(loaded);
  const summary = summarizeTrials(trials);
  const taskCount = Array.isArray(loaded.raw.tasks) ? loaded.raw.tasks.length : uniqueStrings(trials.map((trial) => trial.taskIdSha256)).length;
  const agentInfo = asOptionalJsonObject(info.agent_info);
  const userInfo = asOptionalJsonObject(info.user_info);
  return {
    domain,
    modality,
    ...(jsonString(info, "retrieval_config") !== undefined ? { retrievalConfig: jsonString(info, "retrieval_config")! } : {}),
    resultPath: loaded.path,
    sourceKind: "tau-results",
    ...(agentInfo !== undefined && jsonString(agentInfo, "llm") !== undefined ? { agentLlm: jsonString(agentInfo, "llm")! } : {}),
    ...(userInfo !== undefined && jsonString(userInfo, "llm") !== undefined ? { userLlm: jsonString(userInfo, "llm")! } : {}),
    ...(jsonString(info, "git_commit") !== undefined ? { gitCommit: jsonString(info, "git_commit")! } : {}),
    ...(jsonNumber(info, "num_trials") !== undefined ? { numTrials: jsonNumber(info, "num_trials")! } : {}),
    taskCount,
    totalSimulations: trials.length,
    evaluatedSimulations: summary.evaluatedSimulations,
    resolvedTrials: summary.resolvedTrials,
    unresolvedTrials: summary.unresolvedTrials,
    infrastructureErrors: summary.infrastructureErrors,
    successRate: summary.successRate,
    averageReward: summary.averageReward,
    passAtK: summary.passAtK,
    ...(summary.averageAgentCost !== undefined ? { averageAgentCost: summary.averageAgentCost } : {}),
    ...(summary.averageUserCost !== undefined ? { averageUserCost: summary.averageUserCost } : {}),
    terminationReasonCounts: summary.terminationReasonCounts,
    artifactRefs: [loaded.resultArtifact, ...loaded.simulationArtifacts]
  };
}

function domainTrialsFromLoadedResults(loaded: LoadedTauResults): TauBenchTrialEvidence[] {
  const info = asOptionalJsonObject(loaded.raw.info);
  const environmentInfo = asOptionalJsonObject(info?.environment_info);
  const domain = jsonString(environmentInfo, "domain_name") ?? "unknown";
  return loaded.simulations.map((simulation, index) => {
    const taskId = jsonString(simulation, "task_id") ?? String(index);
    const rewardInfo = asOptionalJsonObject(simulation.reward_info);
    const reward = jsonNumber(rewardInfo, "reward");
    const terminationReason = jsonString(simulation, "termination_reason");
    const infrastructureError = terminationReason === "infrastructure_error";
    const trial: TauBenchTrialEvidence = {
      domain,
      taskIdSha256: hashStrings([domain, taskId]),
      ...(jsonNumber(simulation, "trial") !== undefined ? { trial: jsonNumber(simulation, "trial")! } : {}),
      ...(reward !== undefined ? { reward } : {}),
      success: reward !== undefined && isSuccessfulReward(reward),
      ...(terminationReason !== undefined ? { terminationReason } : {}),
      infrastructureError,
      ...(jsonNumber(simulation, "agent_cost") !== undefined ? { agentCost: jsonNumber(simulation, "agent_cost")! } : {}),
      ...(jsonNumber(simulation, "user_cost") !== undefined ? { userCost: jsonNumber(simulation, "user_cost")! } : {}),
      ...(jsonNumber(simulation, "duration") !== undefined ? { durationSeconds: jsonNumber(simulation, "duration")! } : {})
    };
    return trial;
  });
}

function parseTauSubmission(raw: JsonObject, artifact: TauBenchArtifactRef, inputPath: string): TauBenchDomainEvidence[] {
  const results = asJsonObject(raw.results, "submission.results");
  const domains: TauBenchDomainEvidence[] = [];
  for (const domain of ["retail", "airline", "telecom", "banking_knowledge"]) {
    const domainResults = asOptionalJsonObject(results[domain]);
    if (domainResults === undefined) {
      continue;
    }
    const passAtK = submissionPassAtK(domainResults);
    const pass1 = passAtK["1"] ?? 0;
    domains.push({
      domain,
      modality: jsonString(raw, "modality") === "voice" ? "voice" : "text",
      ...(jsonString(domainResults, "retrieval_config") !== undefined ? { retrievalConfig: jsonString(domainResults, "retrieval_config")! } : {}),
      resultPath: inputPath,
      sourceKind: "leaderboard-submission",
      ...(jsonString(raw, "model_name") !== undefined ? { agentLlm: jsonString(raw, "model_name")! } : {}),
      ...(asOptionalJsonObject(raw.methodology) !== undefined && jsonString(asOptionalJsonObject(raw.methodology), "user_simulator") !== undefined
        ? { userLlm: jsonString(asOptionalJsonObject(raw.methodology), "user_simulator")! }
        : {}),
      taskCount: 0,
      totalSimulations: 0,
      evaluatedSimulations: 0,
      resolvedTrials: 0,
      unresolvedTrials: 0,
      infrastructureErrors: 0,
      successRate: pass1,
      averageReward: pass1,
      passAtK,
      ...(jsonNumber(domainResults, "cost") !== undefined ? { averageAgentCost: jsonNumber(domainResults, "cost")! } : {}),
      terminationReasonCounts: {},
      artifactRefs: [artifact]
    });
  }
  return domains;
}

function summarizeTauEvidence(
  domains: readonly TauBenchDomainEvidence[],
  trials: readonly TauBenchTrialEvidence[],
  explicitDatasetVersion: string | undefined
): TauBenchReferenceRunSummary {
  const sourceKind = uniqueStrings(domains.map((domain) => domain.sourceKind)).length === 1
    ? domains[0]?.sourceKind ?? "tau-results"
    : "mixed";
  const domainNames = uniqueStrings(domains.map((domain) => domain.domain));
  const modality = uniqueStrings(domains.map((domain) => domain.modality)).length === 1 ? domains[0]?.modality ?? "unknown" : "unknown";
  const agentModels = uniqueStrings(domains.map((domain) => domain.agentLlm).filter(isString));
  const userModels = uniqueStrings(domains.map((domain) => domain.userLlm).filter(isString));
  const summary = trials.length > 0
    ? summarizeTrials(trials)
    : summarizeDomainMetrics(domains);
  const datasetVersion = explicitDatasetVersion ?? uniqueStrings(domains.map((domain) => domain.gitCommit).filter(isString))[0];
  const coreDomainCoverage = {
    retail: domainNames.includes("retail"),
    airline: domainNames.includes("airline"),
    telecom: domainNames.includes("telecom")
  };
  return {
    sourceKind,
    domains: domainNames,
    modality,
    domainCount: domainNames.length,
    coreDomainCoverage,
    allCoreDomainsPresent: TAU_BENCH_CORE_DOMAINS.every((domain) => coreDomainCoverage[domain]),
    ...(datasetVersion !== undefined ? { datasetVersion } : {}),
    ...(agentModels.length === 1 ? { agentLlm: agentModels[0] } : {}),
    ...(userModels.length === 1 ? { userLlm: userModels[0] } : {}),
    consistentModelConfig: agentModels.length <= 1 && userModels.length <= 1,
    taskCount: sum(domains.map((domain) => domain.taskCount)),
    totalSimulations: summary.totalSimulations,
    evaluatedSimulations: summary.evaluatedSimulations,
    resolvedTrials: summary.resolvedTrials,
    unresolvedTrials: summary.unresolvedTrials,
    infrastructureErrors: summary.infrastructureErrors,
    successRate: summary.successRate,
    averageReward: summary.averageReward,
    passAtK: summary.passAtK,
    ...(summary.averageAgentCost !== undefined ? { averageAgentCost: summary.averageAgentCost } : {}),
    ...(summary.averageUserCost !== undefined ? { averageUserCost: summary.averageUserCost } : {}),
    terminationReasonCounts: summary.terminationReasonCounts,
    benchmarkPrivate: true
  };
}

function summarizeTrials(trials: readonly TauBenchTrialEvidence[]): {
  readonly totalSimulations: number;
  readonly evaluatedSimulations: number;
  readonly resolvedTrials: number;
  readonly unresolvedTrials: number;
  readonly infrastructureErrors: number;
  readonly successRate: number;
  readonly averageReward: number;
  readonly passAtK: Readonly<Record<string, number | null>>;
  readonly averageAgentCost?: number;
  readonly averageUserCost?: number;
  readonly terminationReasonCounts: Readonly<Record<string, number>>;
} {
  const evaluated = trials.filter((trial) => !trial.infrastructureError);
  const resolvedTrials = evaluated.filter((trial) => trial.success).length;
  const unresolvedTrials = evaluated.length - resolvedTrials;
  const rewards = evaluated.map((trial) => trial.reward).filter(isNumber);
  const agentCosts = evaluated.map((trial) => trial.agentCost).filter(isNumber);
  const userCosts = evaluated.map((trial) => trial.userCost).filter(isNumber);
  return {
    totalSimulations: trials.length,
    evaluatedSimulations: evaluated.length,
    resolvedTrials,
    unresolvedTrials,
    infrastructureErrors: trials.length - evaluated.length,
    successRate: evaluated.length === 0 ? 0 : resolvedTrials / evaluated.length,
    averageReward: rewards.length === 0 ? 0 : sum(rewards) / rewards.length,
    passAtK: computePassAtK(evaluated),
    ...(agentCosts.length > 0 ? { averageAgentCost: sum(agentCosts) / agentCosts.length } : {}),
    ...(userCosts.length > 0 ? { averageUserCost: sum(userCosts) / userCosts.length } : {}),
    terminationReasonCounts: countBy(trials.map((trial) => trial.terminationReason ?? "unknown"))
  };
}

function summarizeDomainMetrics(domains: readonly TauBenchDomainEvidence[]): ReturnType<typeof summarizeTrials> {
  const passKeys = uniqueStrings(domains.flatMap((domain) => Object.keys(domain.passAtK)));
  const passAtK: Record<string, number | null> = {};
  for (const key of passKeys) {
    const values = domains.map((domain) => domain.passAtK[key]).filter(isNumber);
    passAtK[key] = values.length === 0 ? null : sum(values) / values.length;
  }
  const evaluatedSimulations = sum(domains.map((domain) => domain.evaluatedSimulations));
  const totalSimulations = sum(domains.map((domain) => domain.totalSimulations));
  const resolvedTrials = sum(domains.map((domain) => domain.resolvedTrials));
  const rewards = domains.map((domain) => domain.averageReward).filter(isNumber);
  const agentCosts = domains.map((domain) => domain.averageAgentCost).filter(isNumber);
  const userCosts = domains.map((domain) => domain.averageUserCost).filter(isNumber);
  return {
    totalSimulations,
    evaluatedSimulations,
    resolvedTrials,
    unresolvedTrials: sum(domains.map((domain) => domain.unresolvedTrials)),
    infrastructureErrors: sum(domains.map((domain) => domain.infrastructureErrors)),
    successRate: evaluatedSimulations === 0 ? (passAtK["1"] ?? 0) ?? 0 : resolvedTrials / evaluatedSimulations,
    averageReward: rewards.length === 0 ? 0 : sum(rewards) / rewards.length,
    passAtK,
    ...(agentCosts.length > 0 ? { averageAgentCost: sum(agentCosts) / agentCosts.length } : {}),
    ...(userCosts.length > 0 ? { averageUserCost: sum(userCosts) / userCosts.length } : {}),
    terminationReasonCounts: mergeCounts(domains.map((domain) => domain.terminationReasonCounts))
  };
}

function computePassAtK(trials: readonly TauBenchTrialEvidence[]): Readonly<Record<string, number | null>> {
  const byTask = new Map<string, TauBenchTrialEvidence[]>();
  for (const trial of trials) {
    const list = byTask.get(trial.taskIdSha256) ?? [];
    list.push(trial);
    byTask.set(trial.taskIdSha256, list);
  }
  if (byTask.size === 0) {
    return {};
  }
  const minTrials = Math.min(...Array.from(byTask.values()).map((values) => values.length));
  const passAtK: Record<string, number | null> = {};
  for (let k = 1; k <= Math.min(4, minTrials); k += 1) {
    const scores = Array.from(byTask.values()).map((values) => passHatK(values.length, values.filter((trial) => trial.success).length, k));
    passAtK[String(k)] = scores.length === 0 ? null : sum(scores) / scores.length;
  }
  return passAtK;
}

function passHatK(numTrials: number, successCount: number, k: number): number {
  if (numTrials < k) {
    return 0;
  }
  return combinations(successCount, k) / combinations(numTrials, k);
}

function combinations(n: number, k: number): number {
  if (k > n) {
    return 0;
  }
  let numerator = 1;
  let denominator = 1;
  for (let i = 1; i <= k; i += 1) {
    numerator *= n - (k - i);
    denominator *= i;
  }
  return numerator / denominator;
}

function tauGateReasons(
  evidence: TauBenchReferenceRunEvidence,
  thresholds: TauBenchReferenceGateResult["thresholds"]
): string[] {
  const reasons: string[] = [];
  if (evidence.summary.successRate < thresholds.minSuccessRate) {
    reasons.push(`success rate ${evidence.summary.successRate.toFixed(4)} is below required ${thresholds.minSuccessRate.toFixed(4)}`);
  }
  if (thresholds.minAverageReward !== undefined && evidence.summary.averageReward < thresholds.minAverageReward) {
    reasons.push(`average reward ${evidence.summary.averageReward.toFixed(4)} is below required ${thresholds.minAverageReward.toFixed(4)}`);
  }
  for (const [k, minimum] of Object.entries(thresholds.minPassAtK)) {
    const value = evidence.summary.passAtK[k];
    if (value === undefined || value === null) {
      reasons.push(`pass^${k} is missing`);
    } else if (value < minimum) {
      reasons.push(`pass^${k} ${value.toFixed(4)} is below required ${minimum.toFixed(4)}`);
    }
  }
  if (thresholds.minTrials !== undefined && evidence.summary.totalSimulations < thresholds.minTrials) {
    reasons.push(`total simulations ${evidence.summary.totalSimulations} is below required ${thresholds.minTrials}`);
  }
  if (thresholds.minEvaluatedSimulations !== undefined && evidence.summary.evaluatedSimulations < thresholds.minEvaluatedSimulations) {
    reasons.push(`evaluated simulations ${evidence.summary.evaluatedSimulations} is below required ${thresholds.minEvaluatedSimulations}`);
  }
  if (thresholds.maxUnresolvedTrials !== undefined && evidence.summary.unresolvedTrials > thresholds.maxUnresolvedTrials) {
    reasons.push(`unresolved trials ${evidence.summary.unresolvedTrials} exceeds allowed ${thresholds.maxUnresolvedTrials}`);
  }
  if (evidence.summary.infrastructureErrors > thresholds.maxInfrastructureErrors) {
    reasons.push(`infrastructure errors ${evidence.summary.infrastructureErrors} exceeds allowed ${thresholds.maxInfrastructureErrors}`);
  }
  for (const domain of thresholds.requiredDomains) {
    if (!evidence.summary.domains.includes(domain)) {
      reasons.push(`required domain ${domain} is missing`);
    }
  }
  if (thresholds.requireCoreDomains && !evidence.summary.allCoreDomainsPresent) {
    reasons.push("core domains retail, airline, and telecom are not all present");
  }
  if (thresholds.requireDatasetPinned && evidence.summary.datasetVersion === undefined) {
    reasons.push("dataset version or tau git commit is missing");
  }
  if (thresholds.requireConsistentModelConfig && !evidence.summary.consistentModelConfig) {
    reasons.push("agent/user model configuration is inconsistent across domains");
  }
  if (evidence.integrity.integrityViolations > thresholds.maxIntegrityViolations) {
    reasons.push(`integrity violations ${evidence.integrity.integrityViolations} exceeds allowed ${thresholds.maxIntegrityViolations}`);
  }
  return reasons;
}

function tauIntegrityViolations(summary: TauBenchReferenceRunSummary): number {
  let count = 0;
  if (!summary.consistentModelConfig) {
    count += 1;
  }
  if (summary.infrastructureErrors > 0) {
    count += summary.infrastructureErrors;
  }
  return count;
}

async function readTauSimulations(inputPath: string, raw: JsonObject): Promise<JsonObject[]> {
  if (Array.isArray(raw.simulations)) {
    return raw.simulations.map((item, index) => asJsonObject(item, `simulations[${index}]`));
  }
  const resolved = path.resolve(inputPath);
  const simulationsDir = (await isDirectory(resolved)) ? path.join(resolved, "simulations") : path.join(path.dirname(resolved), "simulations");
  if (!await isDirectory(simulationsDir)) {
    return [];
  }
  const files = (await readdir(simulationsDir)).filter((file) => file.endsWith(".json")).sort();
  return Promise.all(files.map(async (file) => parseJsonObject(await readFile(path.join(simulationsDir, file), "utf8"), path.join(simulationsDir, file))));
}

async function simulationArtifactRefs(inputPath: string): Promise<TauBenchArtifactRef[]> {
  const resolved = path.resolve(inputPath);
  const simulationsDir = (await isDirectory(resolved)) ? path.join(resolved, "simulations") : path.join(path.dirname(resolved), "simulations");
  if (!await isDirectory(simulationsDir)) {
    return [];
  }
  const files = (await readdir(simulationsDir)).filter((file) => file.endsWith(".json")).sort();
  return Promise.all(files.map((file) => artifactRef(path.join(simulationsDir, file), "simulation")));
}

function resolveResultsJsonPath(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  if (path.basename(resolved).endsWith(".json")) {
    return resolved;
  }
  return path.join(resolved, "results.json");
}

async function artifactRef(filePath: string, kind: TauBenchArtifactRef["kind"]): Promise<TauBenchArtifactRef> {
  const resolved = path.resolve(filePath);
  const [bytes, content] = await Promise.all([
    stat(resolved).then((value) => value.size),
    readFile(resolved)
  ]);
  return {
    kind,
    path: resolved,
    sha256: createHash("sha256").update(content).digest("hex"),
    bytes,
    redacted: true
  };
}

function isSubmissionJson(raw: JsonObject): boolean {
  return asOptionalJsonObject(raw.results) !== undefined &&
    (jsonString(raw, "model_name") !== undefined || jsonString(raw, "submission_date") !== undefined);
}

function submissionPassAtK(raw: JsonObject): Readonly<Record<string, number | null>> {
  const entries: Array<[string, number | null]> = [];
  for (let k = 1; k <= 4; k += 1) {
    const value = jsonNumber(raw, `pass_${k}`);
    entries.push([String(k), value === undefined ? null : value / 100]);
  }
  return Object.fromEntries(entries);
}

function boundedPassAtK(value: Readonly<Record<string, number>>): Readonly<Record<string, number>> {
  const entries: Array<[string, number]> = [];
  for (const [key, minimum] of Object.entries(value)) {
    if (!/^[1-9]\d*$/.test(key)) {
      throw new Error(`minPassAtK key must be a positive integer string: ${key}`);
    }
    entries.push([key, boundedNumber(minimum, `minPassAtK.${key}`, 0, 1)]);
  }
  return Object.fromEntries(entries);
}

function parseJsonObject(content: string, label: string): JsonObject {
  return asJsonObject(JSON.parse(content) as unknown, label);
}

function asJsonObject(value: unknown, label: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected object at ${label}.`);
  }
  return value as JsonObject;
}

function asOptionalJsonObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function jsonString(raw: JsonObject | undefined, key: string): string | undefined {
  const value = raw?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function jsonNumber(raw: JsonObject | undefined, key: string): number | undefined {
  const value = raw?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function appendOption(command: string[], flag: string, value: string | number | undefined): void {
  if (value !== undefined) {
    command.push(flag, String(value));
  }
}

function tauDomainFromText(value: string): TauBenchDomainName {
  if (!TAU_BENCH_DOMAINS.includes(value as TauBenchDomainName)) {
    throw new Error(`Unsupported tau-bench domain ${value}.`);
  }
  return value as TauBenchDomainName;
}

function nonEmptyText(value: string | undefined, label: string): string {
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value;
}

function textList(values: readonly string[], label: string): readonly string[] {
  return values.map((value, index) => nonEmptyText(value, `${label}[${index}]`));
}

function uniqueTextList(values: readonly string[], label: string): string[] {
  return uniqueStrings(textList(values, label));
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values)).sort();
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value;
}

function optionalPositiveInteger(value: number | undefined, label: string): number | undefined {
  return value === undefined ? undefined : positiveInteger(value, label);
}

function optionalNonNegativeInteger(value: number | undefined, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  return value;
}

function integer(value: number, label: string): number {
  if (!Number.isInteger(value)) {
    throw new Error(`${label} must be an integer.`);
  }
  return value;
}

function positiveNumber(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive number.`);
  }
  return value;
}

function boundedNumber(value: number, label: string, min: number, max: number): number {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${label} must be between ${min} and ${max}.`);
  }
  return value;
}

function isSuccessfulReward(reward: number): boolean {
  return reward >= 1 - 1e-6 && reward <= 1 + 1e-6;
}

async function isDirectory(itemPath: string): Promise<boolean> {
  return stat(itemPath).then((value) => value.isDirectory()).catch(() => false);
}

function countBy(values: readonly string[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

function mergeCounts(records: readonly Readonly<Record<string, number>>[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const record of records) {
    for (const [key, value] of Object.entries(record)) {
      counts[key] = (counts[key] ?? 0) + value;
    }
  }
  return counts;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function firstNumber(...values: Array<number | null | undefined>): number {
  return values.find(isNumber) ?? 0;
}

function hashStrings(values: readonly string[]): string {
  const hash = createHash("sha256");
  for (const value of values) {
    hash.update(value);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function compact(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}
