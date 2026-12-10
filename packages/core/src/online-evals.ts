/**
 * Online evaluation of a released agent: turn production runs and eval results into observations, then
 * judge a release against a window of them.
 *
 * An observation is one scored outcome tied to an agent and, ideally, a release. A finished durable run
 * becomes one (pass when it succeeded), and so does each case of an eval suite result.
 * `evaluateAgentReleaseOnlineEvalWindow` checks the observations for one release against a policy:
 * enough of them, a high enough pass rate and average score, fresh enough, and carrying the required
 * tags. The CLI runs this as `omega release online-evals`.
 */

import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import { runOutputNonPassingVerification, verificationAccountingMetadata } from "./verification-accounting.js";
import type { EvalSuiteResult } from "./evals.js";
import type { DurableRunRecord } from "./runs.js";
import type { AgentReleaseEnvironment, AgentReleaseRecord } from "./releases.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * Where an observation came from: a finished `durable_run`, an `eval_run` case, or a `manual` entry.
 */
export type AgentOnlineEvalObservationSource = "durable_run" | "eval_run" | "manual";
/**
 * A window's verdict: `failed` when any finding failed, `warning` when any warned, `passed` otherwise.
 */
export type AgentOnlineEvalWindowStatus = "passed" | "warning" | "failed";
/** One finding's verdict. */
export type AgentOnlineEvalFindingStatus = "passed" | "warning" | "failed";
/**
 * What a finding checks: observation `coverage`, `pass_rate`, `average_score`, `freshness`,
 * `release_pin` (observations matched by agent only) or `required_tags`.
 */
export type AgentOnlineEvalFindingKind =
  | "coverage"
  | "pass_rate"
  | "average_score"
  | "freshness"
  | "release_pin"
  | "required_tags";

/** One scored outcome of an agent, ideally pinned to a release. */
export interface AgentOnlineEvalObservation {
  /** Deterministic id, derived from the source and the run it describes. */
  readonly id: string;
  /** Where the observation came from. */
  readonly source: AgentOnlineEvalObservationSource;
  /**
   * The release it belongs to. An observation without one matches a release only when the policy sets
   * `includeUnpinnedAgentObservations`.
   */
  readonly releaseId?: string | undefined;
  /** Fingerprint of that release. */
  readonly releaseFingerprint?: string | undefined;
  /** The agent. It must equal the release's agent to count. */
  readonly agentId: string;
  /** The release environment. */
  readonly environment?: AgentReleaseEnvironment | undefined;
  /** The eval suite, for an eval observation. */
  readonly suiteId?: string | undefined;
  /** The eval case, for an eval observation. */
  readonly caseId?: string | undefined;
  /** The run observed. */
  readonly runId?: string | undefined;
  /** The run's trace. */
  readonly traceId?: string | undefined;
  /** ISO-8601 time of the outcome. Freshness is measured from it. */
  readonly observedAt: string;
  /** Whether the outcome passed. */
  readonly passed: boolean;
  /** Score from 0 to 1. A durable run scores 1 when it succeeded and 0 otherwise. */
  readonly score: number;
  /** Run duration, when both start and end are known. */
  readonly latencyMs?: number | undefined;
  /** Labels, matched against the policy's `requiredTags`. */
  readonly tags?: readonly string[] | undefined;
  /** One-sentence description. */
  readonly summary: string;
  /** Free-form JSON, such as the judge results of an eval case. */
  readonly metadata?: JsonObject | undefined;
}

/** The thresholds a release's online eval window must meet. Every field is optional. */
export interface AgentOnlineEvalPolicy {
  /**
   * Policy id, recorded on the window.
   *
   * @default "release-online-eval-policy"
   */
  readonly id?: string | undefined;
  /**
   * Fewest eligible observations for the `coverage` finding to pass.
   *
   * @default 1
   */
  readonly minObservations?: number | undefined;
  /**
   * Lowest pass rate, from 0 to 1, for the `pass_rate` finding to pass.
   *
   * @default 0.95
   */
  readonly minPassRate?: number | undefined;
  /**
   * Lowest average score, from 0 to 1, for the `average_score` finding to pass.
   *
   * @default 0.8
   */
  readonly minAverageScore?: number | undefined;
  /**
   * Observations older than this, measured from the evaluation time, are stale and not counted. When
   * set, a `freshness` finding is added. When absent, age is not checked.
   */
  readonly maxObservationAgeMs?: number | undefined;
  /**
   * Also count observations of the release's agent that carry no release id. They add a `release_pin`
   * warning.
   */
  readonly includeUnpinnedAgentObservations?: boolean | undefined;
  /**
   * With `maxObservationAgeMs` set: fail the `freshness` finding when no fresh observation remains. Set
   * false to only warn.
   *
   * @default true
   */
  readonly failOnStale?: boolean | undefined;
  /**
   * Only observations carrying every one of these tags count. A `required_tags` finding fails when none
   * does.
   */
  readonly requiredTags?: readonly string[] | undefined;
  /** Free-form JSON copied onto the window. */
  readonly metadata?: JsonObject | undefined;
}

/** One check in an online eval window. */
export interface AgentOnlineEvalFinding {
  /** Finding id. */
  readonly id: string;
  /** What the finding checks. */
  readonly kind: AgentOnlineEvalFindingKind;
  /** The finding's verdict. */
  readonly status: AgentOnlineEvalFindingStatus;
  /** The measured value, such as the pass rate. */
  readonly observed?: number | undefined;
  /** The policy threshold it was compared with. */
  readonly threshold?: number | undefined;
  /** One-sentence explanation. */
  readonly summary: string;
  /** Finding details, such as the required tags. */
  readonly metadata?: JsonObject | undefined;
}

/** The result of judging one release against its online observations. */
export interface AgentReleaseOnlineEvalWindow {
  /** Window id, derived from the release and policy ids. */
  readonly id: string;
  /** The release judged. */
  readonly releaseId: string;
  /** Its fingerprint. */
  readonly releaseFingerprint: string;
  /** Its agent. */
  readonly agentId: string;
  /** Its environment. */
  readonly environment: AgentReleaseEnvironment;
  /** The policy applied. */
  readonly policyId: string;
  /** The verdict. */
  readonly status: AgentOnlineEvalWindowStatus;
  /** ISO-8601 time of the evaluation. */
  readonly evaluatedAt: string;
  /** Observations that matched the release and the required tags. */
  readonly totalObservations: number;
  /**
   * Of those, the ones counted: all of them, or only the fresh ones when `maxObservationAgeMs` is set.
   */
  readonly evaluatedObservations: number;
  /** Counted observations that passed. */
  readonly passedObservations: number;
  /** Counted observations that failed. */
  readonly failedObservations: number;
  /** Matching observations older than `maxObservationAgeMs`. */
  readonly staleObservations: number;
  /** Passed divided by counted; 0 when nothing was counted. */
  readonly passRate: number;
  /** Average score of the counted observations; 0 when nothing was counted. */
  readonly averageScore: number;
  /** Time of the oldest counted observation. */
  readonly oldestObservedAt?: string | undefined;
  /** Time of the newest counted observation. */
  readonly newestObservedAt?: string | undefined;
  /** The counted observations. */
  readonly observations: readonly AgentOnlineEvalObservation[];
  /** Every finding. */
  readonly findings: readonly AgentOnlineEvalFinding[];
  /** One-line summary. */
  readonly summary: string;
  /** The policy's metadata. */
  readonly metadata?: JsonObject | undefined;
}

/**
 * Options for `createAgentOnlineEvalObservationFromDurableRun`. Each release field falls back to the
 * run's metadata (`releaseId`, `releaseFingerprint`, `releaseEnvironment`).
 */
export interface AgentOnlineEvalObservationFromDurableRunOptions {
  /** The release the run belongs to. */
  readonly releaseId?: string | undefined;
  /** That release's fingerprint. */
  readonly releaseFingerprint?: string | undefined;
  /** The release environment. */
  readonly environment?: AgentReleaseEnvironment | undefined;
  /** Suite id to record on the observation. */
  readonly suiteId?: string | undefined;
  /** Case id to record on the observation. */
  readonly caseId?: string | undefined;
  /** Tags to record on the observation. */
  readonly tags?: readonly string[] | undefined;
  /** Metadata to record on the observation. */
  readonly metadata?: JsonObject | undefined;
}

/** Options for `createAgentOnlineEvalObservationsFromEvalSuiteResult`. */
export interface AgentOnlineEvalObservationsFromEvalSuiteResultOptions {
  /** Time to stamp on every observation. Defaults to now. */
  readonly observedAt?: string | undefined;
  /**
   * Source to record.
   *
   * @default "eval_run"
   */
  readonly source?: AgentOnlineEvalObservationSource | undefined;
  /** Tags for every observation, replacing each case's own tags. */
  readonly tags?: readonly string[] | undefined;
  /** Metadata merged into every observation's metadata. */
  readonly metadata?: JsonObject | undefined;
}

/** Options for `evaluateAgentReleaseOnlineEvalWindow`. */
export interface AgentOnlineEvalWindowOptions {
  /** Evaluation time, which freshness is measured from. Defaults to now. */
  readonly evaluatedAt?: string | undefined;
}

/**
 * Turns a finished durable run into an observation: passed with score 1 when it succeeded, failed with
 * score 0 when it failed or was cancelled.
 *
 * @param run - A durable run record.
 * @param options - Release details and labels.
 * @returns The observation, or `undefined` when the run has not finished.
 */
export function createAgentOnlineEvalObservationFromDurableRun(
  run: DurableRunRecord,
  options: AgentOnlineEvalObservationFromDurableRunOptions = {}
): AgentOnlineEvalObservation | undefined {
  if (run.status !== "succeeded" && run.status !== "failed" && run.status !== "cancelled") {
    return undefined;
  }
  const releaseId = options.releaseId ?? stringFromJson(run.metadata, "releaseId");
  const releaseFingerprint = options.releaseFingerprint ?? stringFromJson(run.metadata, "releaseFingerprint");
  const environment = options.environment ?? stringFromJson(run.metadata, "releaseEnvironment") as AgentReleaseEnvironment | undefined;
  const observedAt = run.endedAt ?? run.updatedAt;
  const verificationStatus = runOutputNonPassingVerification(run.output);
  const passed = run.status === "succeeded" && verificationStatus === undefined;
  const score = passed ? 1 : 0;
  const latencyMs = run.startedAt !== undefined && run.endedAt !== undefined
    ? Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt))
    : undefined;
  return cleanObject({
    id: `online_eval_obs_${stableFingerprint(cleanObject({
      source: "durable_run",
      runId: run.id,
      traceId: run.traceId,
      releaseId: releaseId ?? null,
      status: run.status
    })).slice(0, 16)}`,
    source: "durable_run",
    releaseId,
    releaseFingerprint,
    agentId: run.agent.id,
    environment,
    suiteId: options.suiteId ?? "release_runtime_health",
    caseId: options.caseId ?? run.id,
    runId: run.id,
    traceId: run.traceId,
    observedAt,
    passed,
    score,
    latencyMs,
    tags: options.tags,
    summary: verificationStatus !== undefined
      ? `Release invocation run ${run.id} verification ${verificationStatus}; not a verified solve.`
      : passed
        ? `Release invocation run ${run.id} succeeded.`
        : `Release invocation run ${run.id} ended with status ${run.status}.`,
    metadata: cleanObject({
      status: run.status,
      runtimeRunId: run.runtimeRunId,
      runtimeTraceId: run.runtimeTraceId,
      error: run.error,
      ...(options.metadata ?? {}),
      ...verificationAccountingMetadata(run.output)
    })
  }) as unknown as AgentOnlineEvalObservation;
}

/**
 * Turns each case of an eval suite result into an observation pinned to a release, carrying the case's
 * pass, score and judge results.
 *
 * @param release - The release that was evaluated.
 * @param result - The eval suite result.
 * @param options - Time, source, tags and metadata.
 * @returns One observation per case.
 */
export function createAgentOnlineEvalObservationsFromEvalSuiteResult(
  release: AgentReleaseRecord,
  result: EvalSuiteResult,
  options: AgentOnlineEvalObservationsFromEvalSuiteResultOptions = {}
): AgentOnlineEvalObservation[] {
  const observedAt = options.observedAt ?? nowIso();
  return result.caseResults.map((caseResult) => {
    const verificationStatus = runOutputNonPassingVerification(caseResult.output);
    const passed = caseResult.passed && verificationStatus === undefined;
    return cleanObject({
    id: `online_eval_obs_${stableFingerprint(cleanObject({
      source: options.source ?? "eval_run",
      releaseId: release.id,
      suiteId: result.id,
      caseId: caseResult.id,
      runId: caseResult.runId
    })).slice(0, 16)}`,
    source: options.source ?? "eval_run",
    releaseId: release.id,
    releaseFingerprint: release.fingerprint,
    agentId: release.agentId,
    environment: release.environment,
    suiteId: result.id,
    caseId: caseResult.id,
    runId: caseResult.runId,
    traceId: caseResult.traceId,
    observedAt,
    passed,
    score: verificationStatus === undefined ? caseResult.score : 0,
    tags: options.tags ?? caseResult.tags,
    summary: verificationStatus === undefined
      ? `Eval case ${caseResult.id} ${passed ? "passed" : "failed"} for release ${release.id}.`
      : `Eval case ${caseResult.id} verification ${verificationStatus}; not a verified solve for release ${release.id}.`,
    metadata: cleanObject({
      evalSuiteId: result.id,
      judgeResults: caseResult.judgeResults.map((judge) => ({
        id: judge.id,
        kind: judge.kind,
        passed: judge.passed,
        score: judge.score,
        required: judge.required,
        reason: judge.reason
      })),
      ...(options.metadata ?? {}),
      ...verificationAccountingMetadata(caseResult.output)
    })
    }) as unknown as AgentOnlineEvalObservation;
  });
}

/**
 * Judges one release against its online observations.
 *
 * Observations count when they belong to the release's agent, are pinned to the release (or unpinned
 * and `includeUnpinnedAgentObservations` is set), carry every `requiredTags` tag, and, with
 * `maxObservationAgeMs`, are fresh. The window always has `coverage`, `pass_rate` and `average_score`
 * findings, plus `freshness`, `required_tags` and `release_pin` findings when those settings apply.
 *
 * @param release - The release.
 * @param observations - Observations from any releases; the matching ones are used.
 * @param policy - Thresholds. Every field has a default.
 * @param options - The evaluation time.
 * @returns The window.
 */
export function evaluateAgentReleaseOnlineEvalWindow(
  release: AgentReleaseRecord,
  observations: readonly AgentOnlineEvalObservation[],
  policy: AgentOnlineEvalPolicy = {},
  options: AgentOnlineEvalWindowOptions = {}
): AgentReleaseOnlineEvalWindow {
  const evaluatedAt = options.evaluatedAt ?? nowIso();
  const policyId = policy.id ?? "release-online-eval-policy";
  const matching = observations.filter((observation) => onlineEvalObservationMatchesRelease(release, observation, policy));
  const releasePinned = observations.filter((observation) => onlineEvalObservationMatchesRelease(release, observation, {
    ...policy,
    requiredTags: undefined
  }));
  const fresh = onlineEvalFreshObservations(matching, policy, evaluatedAt);
  const staleObservations = matching.length - fresh.length;
  const eligible = policy.maxObservationAgeMs !== undefined ? fresh : matching;
  const passedObservations = eligible.filter((observation) => observation.passed).length;
  const failedObservations = eligible.length - passedObservations;
  const passRate = eligible.length > 0 ? passedObservations / eligible.length : 0;
  const averageScore = eligible.length > 0 ? average(eligible.map((observation) => observation.score)) : 0;
  const findings = onlineEvalFindings({
    release,
    policy,
    evaluatedAt,
    releasePinned,
    matching,
    eligible,
    staleObservations,
    passRate,
    averageScore
  });
  const status: AgentOnlineEvalWindowStatus = findings.some((finding) => finding.status === "failed")
    ? "failed"
    : findings.some((finding) => finding.status === "warning")
      ? "warning"
      : "passed";
  const sortedObservedAt = eligible.map((observation) => observation.observedAt).sort();
  return cleanObject({
    id: `online_eval_window_${slugForId(release.id)}_${slugForId(policyId)}`,
    releaseId: release.id,
    releaseFingerprint: release.fingerprint,
    agentId: release.agentId,
    environment: release.environment,
    policyId,
    status,
    evaluatedAt,
    totalObservations: matching.length,
    evaluatedObservations: eligible.length,
    passedObservations,
    failedObservations,
    staleObservations,
    passRate,
    averageScore,
    oldestObservedAt: sortedObservedAt[0],
    newestObservedAt: sortedObservedAt.at(-1),
    observations: eligible,
    findings,
    summary: onlineEvalWindowSummary(status, eligible.length, passedObservations, failedObservations, staleObservations, findings),
    metadata: policy.metadata
  }) as unknown as AgentReleaseOnlineEvalWindow;
}

/**
 * @param window - A window.
 * @returns Its totals, rates and findings as JSON, without the observations.
 */
export function summarizeAgentReleaseOnlineEvalWindow(window: AgentReleaseOnlineEvalWindow): JsonObject {
  return cleanObject({
    id: window.id,
    releaseId: window.releaseId,
    agentId: window.agentId,
    environment: window.environment,
    policyId: window.policyId,
    status: window.status,
    evaluatedAt: window.evaluatedAt,
    totalObservations: window.totalObservations,
    evaluatedObservations: window.evaluatedObservations,
    passedObservations: window.passedObservations,
    failedObservations: window.failedObservations,
    staleObservations: window.staleObservations,
    passRate: window.passRate,
    averageScore: window.averageScore,
    findings: window.findings,
    summary: window.summary
  });
}

/**
 * @param window - A window.
 * @returns A few lines of text: the verdict, the release, the totals and each finding.
 */
export function formatAgentReleaseOnlineEvalWindow(window: AgentReleaseOnlineEvalWindow): string {
  return [
    `Omega release online eval: ${window.status}`,
    `Release: ${window.releaseId}`,
    `Policy: ${window.policyId}`,
    `Observations: ${window.passedObservations}/${window.evaluatedObservations} passed`,
    `Pass rate: ${window.passRate.toFixed(2)}`,
    `Average score: ${window.averageScore.toFixed(2)}`,
    window.summary
  ].join("\n");
}

function onlineEvalObservationMatchesRelease(
  release: AgentReleaseRecord,
  observation: AgentOnlineEvalObservation,
  policy: AgentOnlineEvalPolicy
): boolean {
  if (observation.agentId !== release.agentId) {
    return false;
  }
  const releaseMatches = observation.releaseId === release.id ||
    (policy.includeUnpinnedAgentObservations === true && observation.releaseId === undefined);
  if (!releaseMatches) {
    return false;
  }
  const requiredTags = uniqueStrings(policy.requiredTags ?? []);
  if (requiredTags.length === 0) {
    return true;
  }
  const tags = new Set((observation.tags ?? []).map((tag) => tag.trim()).filter(Boolean));
  return requiredTags.every((tag) => tags.has(tag));
}

function onlineEvalFreshObservations(
  observations: readonly AgentOnlineEvalObservation[],
  policy: AgentOnlineEvalPolicy,
  evaluatedAt: string
): AgentOnlineEvalObservation[] {
  if (policy.maxObservationAgeMs === undefined) {
    return [...observations];
  }
  const evaluatedTime = Date.parse(evaluatedAt);
  const maxAgeMs = Math.max(1, Math.floor(policy.maxObservationAgeMs));
  return observations.filter((observation) => {
    const observedTime = Date.parse(observation.observedAt);
    return Number.isFinite(observedTime) && Number.isFinite(evaluatedTime) && evaluatedTime - observedTime <= maxAgeMs;
  });
}

function onlineEvalFindings(input: {
  readonly release: AgentReleaseRecord;
  readonly policy: AgentOnlineEvalPolicy;
  readonly evaluatedAt: string;
  readonly releasePinned: readonly AgentOnlineEvalObservation[];
  readonly matching: readonly AgentOnlineEvalObservation[];
  readonly eligible: readonly AgentOnlineEvalObservation[];
  readonly staleObservations: number;
  readonly passRate: number;
  readonly averageScore: number;
}): AgentOnlineEvalFinding[] {
  const minObservations = Math.max(1, Math.floor(input.policy.minObservations ?? 1));
  const minPassRate = clamp01(input.policy.minPassRate ?? 0.95);
  const minAverageScore = clamp01(input.policy.minAverageScore ?? 0.8);
  const findings: AgentOnlineEvalFinding[] = [
    onlineEvalFinding("coverage", input.eligible.length >= minObservations ? "passed" : "failed", {
      observed: input.eligible.length,
      threshold: minObservations,
      summary: input.eligible.length >= minObservations
        ? `Online eval has ${input.eligible.length} eligible observation(s).`
        : `Online eval needs at least ${minObservations} eligible observation(s).`
    }),
    onlineEvalFinding("pass_rate", input.passRate >= minPassRate ? "passed" : "failed", {
      observed: input.passRate,
      threshold: minPassRate,
      summary: input.passRate >= minPassRate
        ? "Online eval pass rate meets policy."
        : "Online eval pass rate is below policy."
    }),
    onlineEvalFinding("average_score", input.averageScore >= minAverageScore ? "passed" : "failed", {
      observed: input.averageScore,
      threshold: minAverageScore,
      summary: input.averageScore >= minAverageScore
        ? "Online eval average score meets policy."
        : "Online eval average score is below policy."
    })
  ];

  if (input.policy.maxObservationAgeMs !== undefined) {
    const staleStatus: AgentOnlineEvalFindingStatus = input.eligible.length === 0 && input.policy.failOnStale !== false
      ? "failed"
      : input.staleObservations > 0
        ? "warning"
        : "passed";
    findings.push(onlineEvalFinding("freshness", staleStatus, {
      observed: input.staleObservations,
      threshold: input.policy.maxObservationAgeMs,
      summary: staleStatus === "failed"
        ? "Online eval has no fresh release-pinned observations."
        : input.staleObservations > 0
          ? `${input.staleObservations} online eval observation(s) are outside the freshness window.`
          : "Online eval observations are fresh."
    }));
  }

  const requiredTags = uniqueStrings(input.policy.requiredTags ?? []);
  if (requiredTags.length > 0) {
    const missingTagObservationCount = input.releasePinned.length - input.matching.length;
    findings.push(onlineEvalFinding("required_tags", input.matching.length > 0 ? "passed" : "failed", {
      observed: input.matching.length,
      threshold: requiredTags.length,
      summary: input.matching.length > 0
        ? `Online eval observations include required tag coverage: ${requiredTags.join(", ")}.`
        : `Online eval observations are missing required tag coverage: ${requiredTags.join(", ")}.`,
      metadata: cleanObject({
        requiredTags,
        missingTagObservationCount
      })
    }));
  }

  const unpinned = input.matching.filter((observation) => observation.releaseId === undefined).length;
  if (input.policy.includeUnpinnedAgentObservations === true && unpinned > 0) {
    findings.push(onlineEvalFinding("release_pin", "warning", {
      observed: unpinned,
      summary: `${unpinned} observation(s) matched by agent without a release pin.`
    }));
  }

  return findings;
}

function onlineEvalFinding(
  kind: AgentOnlineEvalFindingKind,
  status: AgentOnlineEvalFindingStatus,
  input: {
    readonly observed?: number | undefined;
    readonly threshold?: number | undefined;
    readonly summary: string;
    readonly metadata?: JsonObject | undefined;
  }
): AgentOnlineEvalFinding {
  return cleanObject({
    id: `online_eval_${kind}`,
    kind,
    status,
    observed: input.observed,
    threshold: input.threshold,
    summary: input.summary,
    metadata: input.metadata
  }) as unknown as AgentOnlineEvalFinding;
}

function onlineEvalWindowSummary(
  status: AgentOnlineEvalWindowStatus,
  evaluatedObservations: number,
  passedObservations: number,
  failedObservations: number,
  staleObservations: number,
  findings: readonly AgentOnlineEvalFinding[]
): string {
  if (evaluatedObservations === 0) {
    return "No fresh release-pinned online eval observations were available.";
  }
  const stale = staleObservations > 0 ? `, ${staleObservations} stale` : "";
  // A "failed: 2/2 passed" line with no reason reads as a contradiction; name each violated threshold.
  const unmet = findings.filter((finding) => finding.status === "failed").map(unmetOnlineEvalThreshold);
  const reasons = unmet.length > 0 ? ` Unmet: ${unmet.join("; ")}.` : "";
  return `Online eval ${status}: ${passedObservations}/${evaluatedObservations} observation(s) passed, ${failedObservations} failed${stale}.${reasons}`;
}

function unmetOnlineEvalThreshold(finding: AgentOnlineEvalFinding): string {
  const observed = finding.observed ?? 0;
  const threshold = finding.threshold ?? 0;
  switch (finding.kind) {
    case "coverage":
      return `at least ${threshold} eligible observation(s) required, ${observed} found`;
    case "pass_rate":
      return `pass rate ${observed.toFixed(2)} below minimum ${threshold.toFixed(2)}`;
    case "average_score":
      return `average score ${observed.toFixed(2)} below minimum ${threshold.toFixed(2)}`;
    default:
      return finding.summary.replace(/\.$/, "");
  }
}

function average(values: readonly number[]): number {
  return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

function stringFromJson(value: JsonObject | undefined, key: string): string | undefined {
  const item = value?.[key];
  return typeof item === "string" && item.trim() ? item : undefined;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function stableJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item as JsonValue)).join(",")}]`;
  }
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as JsonObject)[key] as JsonValue)}`).join(",")}}`;
}

function slugForId(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return slug ? slug.slice(0, 80) : "value";
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function cleanObject<T extends Record<string, unknown>>(value: T): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      output[key] = toJsonValue(item);
    }
  }
  return output;
}

function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item));
  }
  if (typeof value === "object" && value !== null) {
    return cleanObject(value as Record<string, unknown>);
  }
  return String(value);
}
