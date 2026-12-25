import { withFileStoreLock } from "./file-store-lock.js";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { nowIso } from "./id.js";
import { assertEvalSuite, summarizeEvalSuiteResult, type EvalSuite, type EvalSuiteResult } from "./evals.js";
import type { AgentWorkflow } from "./workflow.js";
import {
  assertWorkflowEvalSuite,
  summarizeWorkflowEvalSuiteResult,
  type WorkflowEvalSuite,
  type WorkflowEvalSuiteResult
} from "./workflow-evals.js";
import { assertSimulationScenario, type SimulationScenario } from "./simulation.js";
import type { OmegaAppProofReleaseEvidence } from "./framework.js";
import type { AgentSpec, JsonObject, JsonValue } from "./types.js";

/**
 * Input for saving a eval suite version. Saving a eval suite whose content matches the latest version
 * returns that version unchanged, unless `forceNewVersion` is set.
 */
export interface EvalSuiteRecordCreateInput {
  /** The eval suite. It is validated before saving. */
  readonly suite: EvalSuite;
  /**
   * Id to file the eval suite under. Defaults to the eval suite's own `id`. Lowercased, with runs of
   * characters other than letters, digits, `_`, `.`, `:` and `-` replaced by `-`.
   */
  readonly suiteId?: string;
  /** Who saved it. */
  readonly authorId?: string;
  /** Labels for filtering. Duplicates are removed. */
  readonly tags?: readonly string[];
  /** Record id of the version this one follows. Defaults to the latest record under the same id. */
  readonly previousVersionId?: string;
  /** Save a new version even when the content matches the latest one. */
  readonly forceNewVersion?: boolean;
  /** Free-form JSON stored on the record. */
  readonly metadata?: JsonObject;
}

/** One saved version of a eval suite. */
export interface EvalSuiteRecord {
  /** Record id, derived from the suite id, version and fingerprint. */
  readonly id: string;
  /** The normalized id the suite is filed under. */
  readonly suiteId: string;
  /** Version number under `suiteId`, starting at 1. */
  readonly version: number;
  /** SHA-256 of the eval suite's canonical JSON. Equal content gives an equal fingerprint. */
  readonly fingerprint: string;
  /** The eval suite's name. */
  readonly name?: string;
  /** The eval suite's description. */
  readonly description?: string;
  /** A copy of the eval suite. */
  readonly suite: EvalSuite;
  /** Labels, without duplicates. */
  readonly tags: readonly string[];
  /** ISO-8601 time the version was saved. */
  readonly createdAt: string;
  /** Who saved it. */
  readonly authorId?: string;
  /** Record id of the version before it. */
  readonly previousVersionId?: string;
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/** Input for recording one eval run. */
export interface EvalRunRecordInput {
  /** The suite that ran. */
  readonly suite: EvalSuite;
  /** The saved suite version that ran, to link the run to it. */
  readonly suiteRecord?: EvalSuiteRecord;
  /** The agent that was evaluated. Its fingerprint is stored with the run. */
  readonly agent: AgentSpec;
  /** The suite result. */
  readonly result: EvalSuiteResult;
  /** Free label, such as `baseline` or `candidate`. */
  readonly label?: string;
  /** Free-form JSON stored on the record. */
  readonly metadata?: JsonObject;
}

/** One recorded eval run: which suite and agent version ran, the totals, and the full result. */
export interface EvalRunRecord {
  /** Record id, derived from the suite, subject, result and time. */
  readonly id: string;
  /** The normalized suite id. */
  readonly suiteId: string;
  /** The saved suite version the run used, when one was given. */
  readonly suiteRecordId?: string;
  /** That suite version's number. */
  readonly suiteVersion?: number;
  /** Fingerprint of the suite content that ran. */
  readonly suiteFingerprint: string;
  /** The agent's id. */
  readonly agentId: string;
  /** The agent's name. */
  readonly agentName?: string;
  /** The agent's model. */
  readonly agentModel: string;
  /** The agent's version, when set. */
  readonly agentVersion?: string;
  /** SHA-256 of the agent spec's canonical JSON. */
  readonly agentFingerprint: string;
  /** Free label, such as `baseline` or `candidate`. */
  readonly label?: string;
  /** Whether every case passed. */
  readonly passed: boolean;
  /** The suite score. */
  readonly score: number;
  /** Cases that passed. */
  readonly passedCases: number;
  /** Cases that failed. */
  readonly failedCases: number;
  /** Trace ids of the case runs, without duplicates. */
  readonly traceIds: readonly string[];
  /** ISO-8601 time the run was recorded. */
  readonly createdAt: string;
  /** A copy of the full suite result. */
  readonly result: EvalSuiteResult;
  /** The result summary, as JSON. */
  readonly summary: JsonObject;
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/**
 * Input for saving a workflow eval suite version. Saving a workflow eval suite whose content matches
 * the latest version returns that version unchanged, unless `forceNewVersion` is set.
 */
export interface WorkflowEvalSuiteRecordCreateInput {
  /** The workflow eval suite. It is validated before saving. */
  readonly suite: WorkflowEvalSuite;
  /**
   * Id to file the workflow eval suite under. Defaults to the workflow eval suite's own `id`.
   * Lowercased, with runs of characters other than letters, digits, `_`, `.`, `:` and `-` replaced by
   * `-`.
   */
  readonly suiteId?: string;
  /** Who saved it. */
  readonly authorId?: string;
  /** Labels for filtering. Duplicates are removed. */
  readonly tags?: readonly string[];
  /** Record id of the version this one follows. Defaults to the latest record under the same id. */
  readonly previousVersionId?: string;
  /** Save a new version even when the content matches the latest one. */
  readonly forceNewVersion?: boolean;
  /** Free-form JSON stored on the record. */
  readonly metadata?: JsonObject;
}

/** One saved version of a workflow eval suite. */
export interface WorkflowEvalSuiteRecord {
  /** Record id, derived from the suite id, version and fingerprint. */
  readonly id: string;
  /** The normalized id the suite is filed under. */
  readonly suiteId: string;
  /** Version number under `suiteId`, starting at 1. */
  readonly version: number;
  /** SHA-256 of the workflow eval suite's canonical JSON. Equal content gives an equal fingerprint. */
  readonly fingerprint: string;
  /** The workflow eval suite's name. */
  readonly name?: string;
  /** The workflow eval suite's description. */
  readonly description?: string;
  /** A copy of the workflow eval suite. */
  readonly suite: WorkflowEvalSuite;
  /** Labels, without duplicates. */
  readonly tags: readonly string[];
  /** ISO-8601 time the version was saved. */
  readonly createdAt: string;
  /** Who saved it. */
  readonly authorId?: string;
  /** Record id of the version before it. */
  readonly previousVersionId?: string;
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/** An agent that took part in a workflow eval run. */
export interface WorkflowEvalRunAgentRef {
  /** The agent's id. */
  readonly id: string;
  /** The agent's name. */
  readonly name?: string;
  /** The agent's model. */
  readonly model: string;
  /** The agent's version, when set. */
  readonly version?: string;
  /** SHA-256 of the agent spec's canonical JSON. */
  readonly fingerprint: string;
}

/** Input for recording one workflow eval run. */
export interface WorkflowEvalRunRecordInput {
  /** The workflow eval suite that ran. */
  readonly suite: WorkflowEvalSuite;
  /** The saved suite version that ran. */
  readonly suiteRecord?: WorkflowEvalSuiteRecord;
  /** The workflow that was evaluated. Its fingerprint is stored with the run. */
  readonly workflow: AgentWorkflow;
  /** The agents the workflow used. Stored as references with fingerprints. */
  readonly agents?: readonly AgentSpec[];
  /** The workflow eval suite result. */
  readonly result: WorkflowEvalSuiteResult;
  /** Free label, such as `baseline` or `candidate`. */
  readonly label?: string;
  /** Free-form JSON stored on the record. */
  readonly metadata?: JsonObject;
}

/** One recorded workflow eval run. `compareWorkflowEvalRuns` compares two of them. */
export interface WorkflowEvalRunRecord {
  /** Record id, derived from the suite, subject, result and time. */
  readonly id: string;
  /** The normalized suite id. */
  readonly suiteId: string;
  /** The saved suite version the run used, when one was given. */
  readonly suiteRecordId?: string;
  /** That suite version's number. */
  readonly suiteVersion?: number;
  /** Fingerprint of the suite content that ran. */
  readonly suiteFingerprint: string;
  /** The workflow's id. */
  readonly workflowId: string;
  /** The workflow's name. */
  readonly workflowName?: string;
  /** SHA-256 of the workflow's canonical JSON. */
  readonly workflowFingerprint: string;
  /** The agents the workflow used. */
  readonly agents: readonly WorkflowEvalRunAgentRef[];
  /** Free label, such as `baseline` or `candidate`. */
  readonly label?: string;
  /** Whether every case passed. */
  readonly passed: boolean;
  /** The suite score. */
  readonly score: number;
  /** Cases that passed. */
  readonly passedCases: number;
  /** Cases that failed. */
  readonly failedCases: number;
  /** Trace ids of the case runs, without duplicates. */
  readonly traceIds: readonly string[];
  /** Ids of the workflow runs, one per case, without duplicates. */
  readonly workflowRunIds: readonly string[];
  /** ISO-8601 time the run was recorded. */
  readonly createdAt: string;
  /** A copy of the full suite result. */
  readonly result: WorkflowEvalSuiteResult;
  /** The result summary, as JSON. */
  readonly summary: JsonObject;
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/**
 * What a comparison change is about: pass `status`, case `coverage`, `failure` counts, `judge`
 * failures, `score`, `duration`, `trajectory` (supersteps, agent runs, tool calls), `identity`
 * (fingerprints) or `lineage` (ids).
 */
export type WorkflowEvalRunComparisonMetric = "status" | "coverage" | "failure" | "judge" | "score" | "duration" | "trajectory" | "identity" | "lineage";
/**
 * Whether a change, or the comparison as a whole, `improved`, `regressed`, `changed` (neither better
 * nor worse) or stayed `unchanged`.
 */
export type WorkflowEvalRunComparisonDirection = "improved" | "regressed" | "changed" | "unchanged";
/**
 * How serious a change is. Regressions in pass status, failed cases, failed workflow runs and failed
 * required judges are `critical`.
 */
export type WorkflowEvalRunComparisonSeverity = "info" | "warning" | "critical";

/** One metric that differs between the baseline and the candidate. */
export interface WorkflowEvalRunComparisonChange {
  /** Stable change id, such as `score.overall` or `failure.failedCases`. */
  readonly id: string;
  /** What the change is about. */
  readonly metric: WorkflowEvalRunComparisonMetric;
  /** Human-readable name of the metric. */
  readonly label: string;
  /** The baseline value. */
  readonly from?: JsonValue | undefined;
  /** The candidate value. */
  readonly to?: JsonValue | undefined;
  /** `to - from`, for numeric metrics with both values. */
  readonly delta?: number | undefined;
  /** Whether the candidate is better, worse or just different on this metric. */
  readonly direction: WorkflowEvalRunComparisonDirection;
  /**
   * For a numeric or status metric: its regression severity when it regressed, `info` otherwise.
   * Identity and lineage changes are `info` or `warning`.
   */
  readonly severity: WorkflowEvalRunComparisonSeverity;
  /** One sentence describing the change. */
  readonly summary: string;
}

/** The result of `compareWorkflowEvalRuns`. */
export interface WorkflowEvalRunComparison {
  /** Comparison id, derived from its fingerprint. */
  readonly id: string;
  /** The baseline run record. */
  readonly baselineRecordId: string;
  /** The candidate run record. */
  readonly candidateRecordId: string;
  /** The baseline's suite id. */
  readonly baselineSuiteId: string;
  /** The candidate's suite id. */
  readonly candidateSuiteId: string;
  /** The baseline's workflow id. */
  readonly baselineWorkflowId: string;
  /** The candidate's workflow id. */
  readonly candidateWorkflowId: string;
  /** ISO-8601 time of the comparison. */
  readonly generatedAt: string;
  /** SHA-256 over the two records, their workflow fingerprints, the status and the changes. */
  readonly fingerprint: string;
  /**
   * `regressed` when any change regressed; otherwise `improved` when any improved; otherwise `changed`
   * when anything differs; otherwise `unchanged`.
   */
  readonly status: WorkflowEvalRunComparisonDirection;
  /** Number of improved changes. */
  readonly improvements: number;
  /** Number of regressed changes. */
  readonly regressions: number;
  /** Number of regressed changes with severity `critical`. */
  readonly criticalRegressions: number;
  /** Every metric that differs. */
  readonly changes: readonly WorkflowEvalRunComparisonChange[];
  /** One-line summary. */
  readonly summary: string;
}

/** Options for `compareWorkflowEvalRuns`. */
export interface WorkflowEvalRunComparisonOptions {
  /** Timestamp for the comparison. Defaults to now. */
  readonly generatedAt?: string;
  /**
   * Change in average workflow duration, in milliseconds, that is ignored.
   *
   * @default 25
   */
  readonly durationToleranceMs?: number;
}

export interface SimulationScenarioRecordCreateInput {
  readonly scenario: SimulationScenario;
  readonly scenarioId?: string;
  readonly authorId?: string;
  readonly tags?: readonly string[];
  readonly previousVersionId?: string;
  readonly forceNewVersion?: boolean;
  readonly metadata?: JsonObject;
}

export interface SimulationScenarioRecord {
  readonly id: string;
  readonly scenarioId: string;
  readonly version: number;
  readonly fingerprint: string;
  readonly name?: string;
  readonly description?: string;
  readonly scenario: SimulationScenario;
  readonly tags: readonly string[];
  readonly createdAt: string;
  readonly authorId?: string;
  readonly previousVersionId?: string;
  readonly metadata?: JsonObject;
}

export interface AppProofBundleRecordCreateInput {
  readonly evidence: OmegaAppProofReleaseEvidence;
  readonly bundleId?: string;
  readonly agentId?: string;
  readonly workflowId?: string;
  readonly releaseId?: string;
  readonly authorId?: string;
  readonly tags?: readonly string[];
  readonly previousVersionId?: string;
  readonly forceNewVersion?: boolean;
  readonly metadata?: JsonObject;
}

export interface AppProofBundleRecord {
  readonly id: string;
  readonly bundleId: string;
  readonly version: number;
  readonly fingerprint: string;
  readonly proofId: string;
  readonly artifactId: string;
  readonly artifactUri?: string;
  readonly passed: boolean;
  readonly stoppedEarly: boolean;
  readonly evalSuites: number;
  readonly workflowEvalSuites?: number;
  readonly simulations: number;
  readonly agentId?: string;
  readonly workflowId?: string;
  readonly releaseId?: string;
  readonly evidence: OmegaAppProofReleaseEvidence;
  readonly tags: readonly string[];
  readonly createdAt: string;
  readonly authorId?: string;
  readonly previousVersionId?: string;
  readonly metadata?: JsonObject;
}

/** Filter for listing eval suite versions. Every field that is set must match. */
export interface EvalSuiteRecordFilter {
  /** Keep versions of this suite (normalized like the saved id). */
  readonly suiteId?: string;
  /** Keep versions that carry this tag. */
  readonly tag?: string;
  /** Keep versions that carry every one of these tags. */
  readonly tags?: readonly string[];
  /** Keep only the last this-many matches, in sorted order. */
  readonly limit?: number;
}

/** Filter for listing eval runs. Every field that is set must match. */
export interface EvalRunRecordFilter {
  /** Keep runs of this suite. */
  readonly suiteId?: string;
  /** Keep runs of this saved suite version. */
  readonly suiteRecordId?: string;
  /** Keep runs of this agent. */
  readonly agentId?: string;
  /** Keep only passing (`true`) or only failing (`false`) runs. */
  readonly passed?: boolean;
  /** Keep only the most recent this-many matches. */
  readonly limit?: number;
}

/** Filter for listing workflow eval suite versions. Every field that is set must match. */
export interface WorkflowEvalSuiteRecordFilter {
  /** Keep versions of this suite. */
  readonly suiteId?: string;
  /** Keep versions that carry this tag. */
  readonly tag?: string;
  /** Keep versions that carry every one of these tags. */
  readonly tags?: readonly string[];
  /** Keep only the last this-many matches, in sorted order. */
  readonly limit?: number;
}

/** Filter for listing workflow eval runs. Every field that is set must match. */
export interface WorkflowEvalRunRecordFilter {
  /** Keep runs of this suite. */
  readonly suiteId?: string;
  /** Keep runs of this saved suite version. */
  readonly suiteRecordId?: string;
  /** Keep runs of this workflow. */
  readonly workflowId?: string;
  /** Keep only passing or only failing runs. */
  readonly passed?: boolean;
  /** Keep only the most recent this-many matches. */
  readonly limit?: number;
}

export interface SimulationScenarioRecordFilter {
  readonly scenarioId?: string;
  readonly tag?: string;
  readonly tags?: readonly string[];
  readonly limit?: number;
}

export interface AppProofBundleRecordFilter {
  readonly bundleId?: string;
  readonly proofId?: string;
  readonly agentId?: string;
  readonly workflowId?: string;
  readonly releaseId?: string;
  readonly tag?: string;
  readonly tags?: readonly string[];
  readonly passed?: boolean;
  readonly limit?: number;
}

export type AppProofBundleComparisonMetric = "status" | "coverage" | "failure" | "score" | "identity" | "lineage";
export type AppProofBundleComparisonDirection = "improved" | "regressed" | "changed" | "unchanged";
export type AppProofBundleComparisonSeverity = "info" | "warning" | "critical";

export interface AppProofBundleComparisonChange {
  readonly id: string;
  readonly metric: AppProofBundleComparisonMetric;
  readonly label: string;
  readonly from?: JsonValue | undefined;
  readonly to?: JsonValue | undefined;
  readonly delta?: number | undefined;
  readonly direction: AppProofBundleComparisonDirection;
  readonly severity: AppProofBundleComparisonSeverity;
  readonly summary: string;
}

export interface AppProofBundleComparison {
  readonly id: string;
  readonly baselineBundleId: string;
  readonly candidateBundleId: string;
  readonly baselineRecordId: string;
  readonly candidateRecordId: string;
  readonly baselineVersion: number;
  readonly candidateVersion: number;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly status: AppProofBundleComparisonDirection;
  readonly improvements: number;
  readonly regressions: number;
  readonly criticalRegressions: number;
  readonly changes: readonly AppProofBundleComparisonChange[];
  readonly summary: string;
}

export interface AppProofBundleComparisonOptions {
  readonly generatedAt?: string;
}

export type AppProofBundleDriftAlertKind =
  | "pass_regression"
  | "stopped_early"
  | "critical_regression"
  | "coverage_regression"
  | "score_regression";

export interface AppProofBundleDriftHistoryAlert {
  readonly id: string;
  readonly kind: AppProofBundleDriftAlertKind;
  readonly severity: AppProofBundleComparisonSeverity;
  readonly bundleId: string;
  readonly baselineRecordId: string;
  readonly candidateRecordId: string;
  readonly changeIds: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject | undefined;
}

export interface AppProofBundleDriftHistoryEntry {
  readonly recordId: string;
  readonly bundleId: string;
  readonly proofId: string;
  readonly version: number;
  readonly createdAt: string;
  readonly passed: boolean;
  readonly stoppedEarly: boolean;
  readonly agentId?: string | undefined;
  readonly workflowId?: string | undefined;
  readonly releaseId?: string | undefined;
  readonly comparison?: AppProofBundleComparison | undefined;
  readonly alerts: readonly AppProofBundleDriftHistoryAlert[];
}

export interface AppProofBundleDriftHistory {
  readonly id: string;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly entries: readonly AppProofBundleDriftHistoryEntry[];
  readonly alerts: readonly AppProofBundleDriftHistoryAlert[];
  readonly summary: JsonObject;
}

export interface AppProofBundleDriftHistoryOptions extends AppProofBundleRecordFilter {
  readonly generatedAt?: string;
  readonly minScoreRegression?: number;
  readonly maxCriticalRegressions?: number;
}

export type AppProofBundleDriftAlertSinkKind = "console" | "webhook" | "team_chat" | "email" | "file" | "ticket" | "custom";
export type AppProofBundleDriftAlertDeliveryCadence = "manual" | "on_change" | "hourly" | "daily" | "weekly";
export type AppProofBundleDriftAlertSuppressionReason =
  | "below_min_severity"
  | "kind_filtered"
  | "bundle_filtered"
  | "proof_filtered"
  | "agent_filtered"
  | "workflow_filtered"
  | "release_filtered";

export interface AppProofBundleDriftAlertSink {
  readonly id: string;
  readonly kind: AppProofBundleDriftAlertSinkKind;
  readonly target?: string | undefined; readonly destination?: string | undefined;
  readonly minSeverity?: AppProofBundleComparisonSeverity | undefined;
  readonly alertKinds?: readonly AppProofBundleDriftAlertKind[] | undefined;
  readonly bundleIds?: readonly string[] | undefined;
  readonly proofIds?: readonly string[] | undefined;
  readonly agentIds?: readonly string[] | undefined;
  readonly workflowIds?: readonly string[] | undefined;
  readonly releaseIds?: readonly string[] | undefined;
  readonly cadence?: AppProofBundleDriftAlertDeliveryCadence | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface AppProofBundleDriftAlertDelivery {
  readonly id: string;
  readonly sinkId: string;
  readonly sinkKind: AppProofBundleDriftAlertSinkKind;
  readonly target?: string | undefined; readonly destination?: string | undefined;
  readonly alertId: string;
  readonly alertKind: AppProofBundleDriftAlertKind;
  readonly severity: AppProofBundleComparisonSeverity;
  readonly bundleId: string;
  readonly proofId?: string | undefined;
  readonly baselineRecordId: string;
  readonly candidateRecordId: string;
  readonly agentId?: string | undefined;
  readonly workflowId?: string | undefined;
  readonly releaseId?: string | undefined;
  readonly title: string;
  readonly message: string;
  readonly dedupeKey: string;
  readonly cadence: AppProofBundleDriftAlertDeliveryCadence;
  readonly createdAt: string;
  readonly metadata?: JsonObject | undefined;
}

export interface AppProofBundleDriftAlertSuppression {
  readonly id: string;
  readonly sinkId: string;
  readonly alertId: string;
  readonly bundleId: string;
  readonly candidateRecordId: string;
  readonly reason: AppProofBundleDriftAlertSuppressionReason;
  readonly summary: string;
}

export interface AppProofBundleDriftAlertDeliveryPlan {
  readonly id: string;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly historyId: string;
  readonly cadence: AppProofBundleDriftAlertDeliveryCadence;
  readonly sinks: readonly AppProofBundleDriftAlertSink[];
  readonly deliveries: readonly AppProofBundleDriftAlertDelivery[];
  readonly suppressions: readonly AppProofBundleDriftAlertSuppression[];
  readonly summary: JsonObject;
}

export interface AppProofBundleDriftAlertDeliveryPlanOptions {
  readonly generatedAt?: string | undefined;
  readonly cadence?: AppProofBundleDriftAlertDeliveryCadence | undefined;
  readonly minSeverity?: AppProofBundleComparisonSeverity | undefined;
  readonly sinks?: readonly AppProofBundleDriftAlertSink[] | undefined;
  readonly maxDeliveries?: number | undefined;
}

/**
 * Stores versioned eval suites, workflow eval suites, simulation scenarios and app proof bundles, and
 * the runs recorded against them. `InMemoryEvalRegistry` keeps them for the life of the process;
 * `FileEvalRegistry` keeps them in one JSON file. Every `list*` method also accepts a bare id in place
 * of a filter.
 */
export interface EvalRegistry {
  /**
   * Saves an eval suite as a new version, or returns the latest version when its content is unchanged.
   */
  saveSuite(input: EvalSuiteRecordCreateInput): Promise<EvalSuiteRecord>;
  /** Returns a saved suite version by record id. */
  getSuite(id: string): Promise<EvalSuiteRecord | undefined>;
  /** Returns the highest version saved under a suite id. */
  latestSuite(suiteId: string): Promise<EvalSuiteRecord | undefined>;
  /** Lists saved suite versions, sorted by suite id and version. */
  listSuites(filter?: EvalSuiteRecordFilter | string): Promise<EvalSuiteRecord[]>;
  /** Records one eval run and returns the stored record. */
  recordRun(input: EvalRunRecordInput): Promise<EvalRunRecord>;
  /** Returns a recorded run by record id. */
  getRun(id: string): Promise<EvalRunRecord | undefined>;
  /** Lists recorded runs, oldest first. */
  listRuns(filter?: EvalRunRecordFilter | string): Promise<EvalRunRecord[]>;
  /** Saves a workflow eval suite as a new version, or returns the latest version when unchanged. */
  saveWorkflowSuite(input: WorkflowEvalSuiteRecordCreateInput): Promise<WorkflowEvalSuiteRecord>;
  /** Returns a saved workflow eval suite version by record id. */
  getWorkflowSuite(id: string): Promise<WorkflowEvalSuiteRecord | undefined>;
  /** Returns the highest version saved under a workflow eval suite id. */
  latestWorkflowSuite(suiteId: string): Promise<WorkflowEvalSuiteRecord | undefined>;
  /** Lists saved workflow eval suite versions. */
  listWorkflowSuites(filter?: WorkflowEvalSuiteRecordFilter | string): Promise<WorkflowEvalSuiteRecord[]>;
  /** Records one workflow eval run and returns the stored record. */
  recordWorkflowRun(input: WorkflowEvalRunRecordInput): Promise<WorkflowEvalRunRecord>;
  /** Returns a recorded workflow eval run by record id. */
  getWorkflowRun(id: string): Promise<WorkflowEvalRunRecord | undefined>;
  /** Lists recorded workflow eval runs, oldest first. */
  listWorkflowRuns(filter?: WorkflowEvalRunRecordFilter | string): Promise<WorkflowEvalRunRecord[]>;
  /** Saves a simulation scenario as a new version, or returns the latest version when unchanged. */
  saveSimulationScenario(input: SimulationScenarioRecordCreateInput): Promise<SimulationScenarioRecord>;
  /** Returns a saved scenario version by record id. */
  getSimulationScenario(id: string): Promise<SimulationScenarioRecord | undefined>;
  /** Returns the highest version saved under a scenario id. */
  latestSimulationScenario(scenarioId: string): Promise<SimulationScenarioRecord | undefined>;
  /** Lists saved scenario versions. */
  listSimulationScenarios(filter?: SimulationScenarioRecordFilter | string): Promise<SimulationScenarioRecord[]>;
  /** Saves an app proof bundle as a new version, or returns the latest version when unchanged. */
  saveAppProofBundle(input: AppProofBundleRecordCreateInput): Promise<AppProofBundleRecord>;
  /** Returns a saved app proof bundle version by record id. */
  getAppProofBundle(id: string): Promise<AppProofBundleRecord | undefined>;
  /** Returns the highest version saved under a bundle id. */
  latestAppProofBundle(bundleId: string): Promise<AppProofBundleRecord | undefined>;
  /** Lists saved app proof bundle versions. */
  listAppProofBundles(filter?: AppProofBundleRecordFilter | string): Promise<AppProofBundleRecord[]>;
}

interface EvalRegistryPayload {
  readonly version: 1 | 2;
  readonly suites: readonly EvalSuiteRecord[];
  readonly runs: readonly EvalRunRecord[];
  readonly workflowSuites?: readonly WorkflowEvalSuiteRecord[];
  readonly workflowRuns?: readonly WorkflowEvalRunRecord[];
  readonly simulationScenarios?: readonly SimulationScenarioRecord[];
  readonly appProofBundles?: readonly AppProofBundleRecord[];
}

/**
 * An `EvalRegistry` that keeps everything in memory for the life of the process.
 *
 * @example
 * ```ts
 * import { InMemoryEvalRegistry } from "@omega/core";
 *
 * const registry = new InMemoryEvalRegistry();
 * const suiteRecord = await registry.saveSuite({ suite });
 * const run = await registry.recordRun({ suite, suiteRecord, agent, result, label: "baseline" });
 * const failing = await registry.listRuns({ suiteId: suite.id, passed: false });
 * ```
 */
export class InMemoryEvalRegistry implements EvalRegistry {
  private readonly suites = new Map<string, EvalSuiteRecord>();
  private readonly runs = new Map<string, EvalRunRecord>();
  private readonly workflowSuites = new Map<string, WorkflowEvalSuiteRecord>();
  private readonly workflowRuns = new Map<string, WorkflowEvalRunRecord>();
  private readonly simulationScenarios = new Map<string, SimulationScenarioRecord>();
  private readonly appProofBundles = new Map<string, AppProofBundleRecord>();

  async saveSuite(input: EvalSuiteRecordCreateInput): Promise<EvalSuiteRecord> {
    const record = createEvalSuiteRecordSync(input, Array.from(this.suites.values()));
    this.suites.set(record.id, record);
    return record;
  }

  async getSuite(id: string): Promise<EvalSuiteRecord | undefined> {
    return this.suites.get(id);
  }

  async latestSuite(suiteId: string): Promise<EvalSuiteRecord | undefined> {
    return latestEvalSuiteRecord(Array.from(this.suites.values()), normalizeSuiteId(suiteId, suiteId));
  }

  async listSuites(filter?: EvalSuiteRecordFilter | string): Promise<EvalSuiteRecord[]> {
    return filterEvalSuiteRecords(Array.from(this.suites.values()), filter);
  }

  async recordRun(input: EvalRunRecordInput): Promise<EvalRunRecord> {
    const record = createEvalRunRecord(input);
    this.runs.set(record.id, record);
    return record;
  }

  async getRun(id: string): Promise<EvalRunRecord | undefined> {
    return this.runs.get(id);
  }

  async listRuns(filter?: EvalRunRecordFilter | string): Promise<EvalRunRecord[]> {
    return filterEvalRunRecords(Array.from(this.runs.values()), filter);
  }

  async saveWorkflowSuite(input: WorkflowEvalSuiteRecordCreateInput): Promise<WorkflowEvalSuiteRecord> {
    const record = createWorkflowEvalSuiteRecordSync(input, Array.from(this.workflowSuites.values()));
    this.workflowSuites.set(record.id, record);
    return record;
  }

  async getWorkflowSuite(id: string): Promise<WorkflowEvalSuiteRecord | undefined> {
    return this.workflowSuites.get(id);
  }

  async latestWorkflowSuite(suiteId: string): Promise<WorkflowEvalSuiteRecord | undefined> {
    return latestWorkflowEvalSuiteRecord(Array.from(this.workflowSuites.values()), normalizeSuiteId(suiteId, suiteId));
  }

  async listWorkflowSuites(filter?: WorkflowEvalSuiteRecordFilter | string): Promise<WorkflowEvalSuiteRecord[]> {
    return filterWorkflowEvalSuiteRecords(Array.from(this.workflowSuites.values()), filter);
  }

  async recordWorkflowRun(input: WorkflowEvalRunRecordInput): Promise<WorkflowEvalRunRecord> {
    const record = createWorkflowEvalRunRecord(input);
    this.workflowRuns.set(record.id, record);
    return record;
  }

  async getWorkflowRun(id: string): Promise<WorkflowEvalRunRecord | undefined> {
    return this.workflowRuns.get(id);
  }

  async listWorkflowRuns(filter?: WorkflowEvalRunRecordFilter | string): Promise<WorkflowEvalRunRecord[]> {
    return filterWorkflowEvalRunRecords(Array.from(this.workflowRuns.values()), filter);
  }

  async saveSimulationScenario(input: SimulationScenarioRecordCreateInput): Promise<SimulationScenarioRecord> {
    const record = createSimulationScenarioRecordSync(input, Array.from(this.simulationScenarios.values()));
    this.simulationScenarios.set(record.id, record);
    return record;
  }

  async getSimulationScenario(id: string): Promise<SimulationScenarioRecord | undefined> {
    return this.simulationScenarios.get(id);
  }

  async latestSimulationScenario(scenarioId: string): Promise<SimulationScenarioRecord | undefined> {
    return latestSimulationScenarioRecord(Array.from(this.simulationScenarios.values()), normalizeSuiteId(scenarioId, scenarioId));
  }

  async listSimulationScenarios(filter?: SimulationScenarioRecordFilter | string): Promise<SimulationScenarioRecord[]> {
    return filterSimulationScenarioRecords(Array.from(this.simulationScenarios.values()), filter);
  }

  async saveAppProofBundle(input: AppProofBundleRecordCreateInput): Promise<AppProofBundleRecord> {
    const record = createAppProofBundleRecordSync(input, Array.from(this.appProofBundles.values()));
    this.appProofBundles.set(record.id, record);
    return record;
  }

  async getAppProofBundle(id: string): Promise<AppProofBundleRecord | undefined> {
    return this.appProofBundles.get(id);
  }

  async latestAppProofBundle(bundleId: string): Promise<AppProofBundleRecord | undefined> {
    return latestAppProofBundleRecord(Array.from(this.appProofBundles.values()), normalizeSuiteId(bundleId, bundleId));
  }

  async listAppProofBundles(filter?: AppProofBundleRecordFilter | string): Promise<AppProofBundleRecord[]> {
    return filterAppProofBundleRecords(Array.from(this.appProofBundles.values()), filter);
  }
}

/** Everything a `FileEvalRegistry` file holds, keyed by record id. A fresh copy per read. */
interface FileEvalRegistryState {
  readonly suites: Map<string, EvalSuiteRecord>;
  readonly runs: Map<string, EvalRunRecord>;
  readonly workflowSuites: Map<string, WorkflowEvalSuiteRecord>;
  readonly workflowRuns: Map<string, WorkflowEvalRunRecord>;
  readonly simulationScenarios: Map<string, SimulationScenarioRecord>;
  readonly appProofBundles: Map<string, AppProofBundleRecord>;
}

/**
 * An `EvalRegistry` stored in one JSON file. The CLI uses it when `--eval-store` names a `.json` file.
 *
 * Every call reads the file afresh, so records written by another registry or process are seen;
 * entries that are not valid records are skipped. Each save holds a cross-process file lock, re-reads
 * the file inside it, and rewrites the whole file through a temporary file and a rename, so concurrent
 * writers do not lose each other's records or number two versions alike.
 */
export class FileEvalRegistry implements EvalRegistry {
  /**
   * @param filePath - The JSON file. It and its parent directories are created on the first save.
   */
  constructor(private readonly filePath: string) {}

  async saveSuite(input: EvalSuiteRecordCreateInput): Promise<EvalSuiteRecord> {
    return this.mutate(async (state) => {
      const record = await createEvalSuiteRecord(input, Array.from(state.suites.values()));
      state.suites.set(record.id, record);
      return record;
    });
  }

  async getSuite(id: string): Promise<EvalSuiteRecord | undefined> {
    return (await this.read()).suites.get(id);
  }

  async latestSuite(suiteId: string): Promise<EvalSuiteRecord | undefined> {
    return latestEvalSuiteRecord(Array.from((await this.read()).suites.values()), normalizeSuiteId(suiteId, suiteId));
  }

  async listSuites(filter?: EvalSuiteRecordFilter | string): Promise<EvalSuiteRecord[]> {
    return filterEvalSuiteRecords(Array.from((await this.read()).suites.values()), filter);
  }

  async recordRun(input: EvalRunRecordInput): Promise<EvalRunRecord> {
    return this.mutate(async (state) => {
      const record = createEvalRunRecord(input);
      state.runs.set(record.id, record);
      return record;
    });
  }

  async getRun(id: string): Promise<EvalRunRecord | undefined> {
    return (await this.read()).runs.get(id);
  }

  async listRuns(filter?: EvalRunRecordFilter | string): Promise<EvalRunRecord[]> {
    return filterEvalRunRecords(Array.from((await this.read()).runs.values()), filter);
  }

  async saveWorkflowSuite(input: WorkflowEvalSuiteRecordCreateInput): Promise<WorkflowEvalSuiteRecord> {
    return this.mutate(async (state) => {
      const record = await createWorkflowEvalSuiteRecord(input, Array.from(state.workflowSuites.values()));
      state.workflowSuites.set(record.id, record);
      return record;
    });
  }

  async getWorkflowSuite(id: string): Promise<WorkflowEvalSuiteRecord | undefined> {
    return (await this.read()).workflowSuites.get(id);
  }

  async latestWorkflowSuite(suiteId: string): Promise<WorkflowEvalSuiteRecord | undefined> {
    return latestWorkflowEvalSuiteRecord(Array.from((await this.read()).workflowSuites.values()), normalizeSuiteId(suiteId, suiteId));
  }

  async listWorkflowSuites(filter?: WorkflowEvalSuiteRecordFilter | string): Promise<WorkflowEvalSuiteRecord[]> {
    return filterWorkflowEvalSuiteRecords(Array.from((await this.read()).workflowSuites.values()), filter);
  }

  async recordWorkflowRun(input: WorkflowEvalRunRecordInput): Promise<WorkflowEvalRunRecord> {
    return this.mutate(async (state) => {
      const record = createWorkflowEvalRunRecord(input);
      state.workflowRuns.set(record.id, record);
      return record;
    });
  }

  async getWorkflowRun(id: string): Promise<WorkflowEvalRunRecord | undefined> {
    return (await this.read()).workflowRuns.get(id);
  }

  async listWorkflowRuns(filter?: WorkflowEvalRunRecordFilter | string): Promise<WorkflowEvalRunRecord[]> {
    return filterWorkflowEvalRunRecords(Array.from((await this.read()).workflowRuns.values()), filter);
  }

  async saveSimulationScenario(input: SimulationScenarioRecordCreateInput): Promise<SimulationScenarioRecord> {
    return this.mutate(async (state) => {
      const record = await createSimulationScenarioRecord(input, Array.from(state.simulationScenarios.values()));
      state.simulationScenarios.set(record.id, record);
      return record;
    });
  }

  async getSimulationScenario(id: string): Promise<SimulationScenarioRecord | undefined> {
    return (await this.read()).simulationScenarios.get(id);
  }

  async latestSimulationScenario(scenarioId: string): Promise<SimulationScenarioRecord | undefined> {
    return latestSimulationScenarioRecord(Array.from((await this.read()).simulationScenarios.values()), normalizeSuiteId(scenarioId, scenarioId));
  }

  async listSimulationScenarios(filter?: SimulationScenarioRecordFilter | string): Promise<SimulationScenarioRecord[]> {
    return filterSimulationScenarioRecords(Array.from((await this.read()).simulationScenarios.values()), filter);
  }

  async saveAppProofBundle(input: AppProofBundleRecordCreateInput): Promise<AppProofBundleRecord> {
    return this.mutate(async (state) => {
      const record = await createAppProofBundleRecord(input, Array.from(state.appProofBundles.values()));
      state.appProofBundles.set(record.id, record);
      return record;
    });
  }

  async getAppProofBundle(id: string): Promise<AppProofBundleRecord | undefined> {
    return (await this.read()).appProofBundles.get(id);
  }

  async latestAppProofBundle(bundleId: string): Promise<AppProofBundleRecord | undefined> {
    return latestAppProofBundleRecord(Array.from((await this.read()).appProofBundles.values()), normalizeSuiteId(bundleId, bundleId));
  }

  async listAppProofBundles(filter?: AppProofBundleRecordFilter | string): Promise<AppProofBundleRecord[]> {
    return filterAppProofBundleRecords(Array.from((await this.read()).appProofBundles.values()), filter);
  }

  /** Lock the file, re-read it, apply one change and write it back, all inside the lock. */
  private mutate<T>(change: (state: FileEvalRegistryState) => Promise<T>): Promise<T> {
    return withFileStoreLock(this.filePath, "eval registry", async () => {
      const state = await this.read();
      const result = await change(state);
      await this.flush(state);
      return result;
    });
  }

  /** Read the file afresh. Each call gets its own maps, so a concurrent read cannot swap state under a write. */
  private async read(): Promise<FileEvalRegistryState> {
    try {
      const raw = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const payload = isJsonObject(raw)
        ? raw as {
            readonly suites?: unknown;
            readonly runs?: unknown;
            readonly workflowSuites?: unknown;
            readonly workflowRuns?: unknown;
            readonly simulationScenarios?: unknown;
            readonly appProofBundles?: unknown;
          }
        : {};
      const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
      return {
        suites: new Map(list(payload.suites).filter(isEvalSuiteRecord).map((record) => [record.id, record])),
        runs: new Map(list(payload.runs).filter(isEvalRunRecord).map((record) => [record.id, record])),
        workflowSuites: new Map(list(payload.workflowSuites).filter(isWorkflowEvalSuiteRecord).map((record) => [record.id, record])),
        workflowRuns: new Map(list(payload.workflowRuns).filter(isWorkflowEvalRunRecord).map((record) => [record.id, record])),
        simulationScenarios: new Map(list(payload.simulationScenarios).filter(isSimulationScenarioRecord).map((record) => [record.id, record])),
        appProofBundles: new Map(list(payload.appProofBundles)
          .map(normalizePersistedAppProofBundleRecord)
          .filter(isAppProofBundleRecord)
          .map((record) => [record.id, record]))
      };
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
      return {
        suites: new Map(),
        runs: new Map(),
        workflowSuites: new Map(),
        workflowRuns: new Map(),
        simulationScenarios: new Map(),
        appProofBundles: new Map()
      };
    }
  }

  private async flush(state: FileEvalRegistryState): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    const payload: EvalRegistryPayload = {
      version: 2,
      suites: sortedEvalSuiteRecords(Array.from(state.suites.values())).map(evalSuiteRecordToJson),
      runs: sortedEvalRunRecords(Array.from(state.runs.values())).map(evalRunRecordToJson),
      workflowSuites: sortedWorkflowEvalSuiteRecords(Array.from(state.workflowSuites.values())).map(workflowEvalSuiteRecordToJson),
      workflowRuns: sortedWorkflowEvalRunRecords(Array.from(state.workflowRuns.values())).map(workflowEvalRunRecordToJson),
      simulationScenarios: sortedSimulationScenarioRecords(Array.from(state.simulationScenarios.values())).map(simulationScenarioRecordToJson),
      appProofBundles: sortedAppProofBundleRecords(Array.from(state.appProofBundles.values())).map(appProofBundleRecordToJson)
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

export function evalSuiteRecordToJson(record: EvalSuiteRecord): EvalSuiteRecord {
  return cleanObject({
    id: record.id,
    suiteId: record.suiteId,
    version: record.version,
    fingerprint: record.fingerprint,
    name: record.name,
    description: record.description,
    suite: cloneJson(record.suite),
    tags: [...record.tags],
    createdAt: record.createdAt,
    authorId: record.authorId,
    previousVersionId: record.previousVersionId,
    metadata: record.metadata
  }) as unknown as EvalSuiteRecord;
}

export function evalRunRecordToJson(record: EvalRunRecord): EvalRunRecord {
  return cleanObject({
    id: record.id,
    suiteId: record.suiteId,
    suiteRecordId: record.suiteRecordId,
    suiteVersion: record.suiteVersion,
    suiteFingerprint: record.suiteFingerprint,
    agentId: record.agentId,
    agentName: record.agentName,
    agentModel: record.agentModel,
    agentVersion: record.agentVersion,
    agentFingerprint: record.agentFingerprint,
    label: record.label,
    passed: record.passed,
    score: record.score,
    passedCases: record.passedCases,
    failedCases: record.failedCases,
    traceIds: [...record.traceIds],
    createdAt: record.createdAt,
    result: cloneJson(record.result),
    summary: cloneJson(record.summary),
    metadata: record.metadata
  }) as unknown as EvalRunRecord;
}

export function workflowEvalSuiteRecordToJson(record: WorkflowEvalSuiteRecord): WorkflowEvalSuiteRecord {
  return cleanObject({
    id: record.id,
    suiteId: record.suiteId,
    version: record.version,
    fingerprint: record.fingerprint,
    name: record.name,
    description: record.description,
    suite: cloneJson(record.suite),
    tags: [...record.tags],
    createdAt: record.createdAt,
    authorId: record.authorId,
    previousVersionId: record.previousVersionId,
    metadata: record.metadata
  }) as unknown as WorkflowEvalSuiteRecord;
}

export function workflowEvalRunRecordToJson(record: WorkflowEvalRunRecord): WorkflowEvalRunRecord {
  return cleanObject({
    id: record.id,
    suiteId: record.suiteId,
    suiteRecordId: record.suiteRecordId,
    suiteVersion: record.suiteVersion,
    suiteFingerprint: record.suiteFingerprint,
    workflowId: record.workflowId,
    workflowName: record.workflowName,
    workflowFingerprint: record.workflowFingerprint,
    agents: cloneJson(record.agents),
    label: record.label,
    passed: record.passed,
    score: record.score,
    passedCases: record.passedCases,
    failedCases: record.failedCases,
    traceIds: [...record.traceIds],
    workflowRunIds: [...record.workflowRunIds],
    createdAt: record.createdAt,
    result: cloneJson(record.result),
    summary: cloneJson(record.summary),
    metadata: record.metadata
  }) as unknown as WorkflowEvalRunRecord;
}

export function simulationScenarioRecordToJson(record: SimulationScenarioRecord): SimulationScenarioRecord {
  return cleanObject({
    id: record.id,
    scenarioId: record.scenarioId,
    version: record.version,
    fingerprint: record.fingerprint,
    name: record.name,
    description: record.description,
    scenario: cloneJson(record.scenario),
    tags: [...record.tags],
    createdAt: record.createdAt,
    authorId: record.authorId,
    previousVersionId: record.previousVersionId,
    metadata: record.metadata
  }) as unknown as SimulationScenarioRecord;
}

export function appProofBundleRecordToJson(record: AppProofBundleRecord): AppProofBundleRecord {
  return cleanObject({
    id: record.id,
    bundleId: record.bundleId,
    version: record.version,
    fingerprint: record.fingerprint,
    proofId: record.proofId,
    artifactId: record.artifactId,
    artifactUri: record.artifactUri,
    passed: record.passed,
    stoppedEarly: record.stoppedEarly,
    evalSuites: record.evalSuites,
    workflowEvalSuites: record.workflowEvalSuites,
    simulations: record.simulations,
    agentId: record.agentId,
    workflowId: record.workflowId,
    releaseId: record.releaseId,
    evidence: cloneJson(record.evidence),
    tags: [...record.tags],
    createdAt: record.createdAt,
    authorId: record.authorId,
    previousVersionId: record.previousVersionId,
    metadata: record.metadata
  }) as unknown as AppProofBundleRecord;
}

export function summarizeEvalSuiteRecord(record: EvalSuiteRecord): JsonObject {
  return cleanObject({
    id: record.id,
    suiteId: record.suiteId,
    version: record.version,
    fingerprint: record.fingerprint,
    name: record.name ?? record.suite.name ?? record.suiteId,
    description: record.description ?? record.suite.description,
    cases: record.suite.cases.length,
    judges: (record.suite.judges ?? []).length + record.suite.cases.reduce((count, evalCase) => count + (evalCase.judges?.length ?? 0), 0),
    tags: [...record.tags],
    createdAt: record.createdAt,
    authorId: record.authorId
  });
}

export function summarizeEvalRunRecord(record: EvalRunRecord): JsonObject {
  return cleanObject({
    id: record.id,
    suiteId: record.suiteId,
    suiteRecordId: record.suiteRecordId,
    suiteVersion: record.suiteVersion,
    suiteFingerprint: record.suiteFingerprint,
    agentId: record.agentId,
    agentName: record.agentName,
    agentModel: record.agentModel,
    agentVersion: record.agentVersion,
    label: record.label,
    passed: record.passed,
    score: record.score,
    passedCases: record.passedCases,
    failedCases: record.failedCases,
    traceIds: [...record.traceIds],
    createdAt: record.createdAt
  });
}

export function summarizeWorkflowEvalSuiteRecord(record: WorkflowEvalSuiteRecord): JsonObject {
  return cleanObject({
    id: record.id,
    suiteId: record.suiteId,
    version: record.version,
    fingerprint: record.fingerprint,
    name: record.name ?? record.suite.name ?? record.suiteId,
    description: record.description ?? record.suite.description,
    cases: record.suite.cases.length,
    judges: (record.suite.judges ?? []).length + record.suite.cases.reduce((count, evalCase) => count + (evalCase.judges?.length ?? 0), 0),
    tags: [...record.tags],
    createdAt: record.createdAt,
    authorId: record.authorId
  });
}

export function summarizeWorkflowEvalRunRecord(record: WorkflowEvalRunRecord): JsonObject {
  return cleanObject({
    id: record.id,
    suiteId: record.suiteId,
    suiteRecordId: record.suiteRecordId,
    suiteVersion: record.suiteVersion,
    suiteFingerprint: record.suiteFingerprint,
    workflowId: record.workflowId,
    workflowName: record.workflowName,
    workflowFingerprint: record.workflowFingerprint,
    agents: record.agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      model: agent.model,
      version: agent.version
    })),
    label: record.label,
    passed: record.passed,
    score: record.score,
    passedCases: record.passedCases,
    failedCases: record.failedCases,
    traceIds: [...record.traceIds],
    workflowRunIds: [...record.workflowRunIds],
    createdAt: record.createdAt
  });
}

/**
 * Compares two recorded workflow eval runs, metric by metric, and says whether the candidate improved
 * or regressed on the baseline.
 *
 * It compares: pass status; case counts; failed cases, failed workflow runs and waiting runs; failed
 * judges and failed required judges; the overall and minimum case score; average duration (within
 * `durationToleranceMs`); supersteps, agent runs and tool calls; and the suite and workflow
 * fingerprints and ids. Only metrics that differ appear in `changes`.
 *
 * @param baseline - The run to compare against.
 * @param candidate - The new run.
 * @param options - Timestamp and duration tolerance.
 * @returns The comparison. `omega workflow eval-compare` prints it, and fails on `criticalRegressions`
 * or `regressions` with `--fail-on-critical` or `--fail-on-regression`.
 *
 * @example
 * ```ts
 * import { compareWorkflowEvalRuns } from "@omega/core";
 *
 * const comparison = compareWorkflowEvalRuns(baselineRecord, candidateRecord);
 * if (comparison.criticalRegressions > 0) throw new Error(comparison.summary);
 * ```
 * Recipe 56 (`examples/cookbook/56-workflow-ab-gate`) gates a workflow change this way through the CLI.
 */
export function compareWorkflowEvalRuns(
  baseline: WorkflowEvalRunRecord,
  candidate: WorkflowEvalRunRecord,
  options: WorkflowEvalRunComparisonOptions = {}
): WorkflowEvalRunComparison {
  const generatedAt = options.generatedAt ?? nowIso();
  const baselineStats = workflowEvalRunStats(baseline);
  const candidateStats = workflowEvalRunStats(candidate);
  const changes: WorkflowEvalRunComparisonChange[] = [];

  addWorkflowEvalRunComparisonChange(changes, workflowEvalBooleanComparisonChange({
    id: "status.passed",
    metric: "status",
    label: "Workflow eval pass status",
    from: baseline.passed,
    to: candidate.passed,
    preferred: true,
    regressionSeverity: "critical"
  }));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalNumericComparisonChange({
    id: "coverage.cases",
    metric: "coverage",
    label: "Workflow eval cases",
    from: baselineStats.totalCases,
    to: candidateStats.totalCases,
    polarity: "higher"
  }));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalNumericComparisonChange({
    id: "coverage.passedCases",
    metric: "coverage",
    label: "Passed workflow eval cases",
    from: baseline.passedCases,
    to: candidate.passedCases,
    polarity: "higher"
  }));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalNumericComparisonChange({
    id: "failure.failedCases",
    metric: "failure",
    label: "Failed workflow eval cases",
    from: baseline.failedCases,
    to: candidate.failedCases,
    polarity: "lower",
    regressionSeverity: "critical"
  }));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalNumericComparisonChange({
    id: "failure.workflowFailures",
    metric: "failure",
    label: "Failed workflow runs",
    from: baselineStats.workflowFailures,
    to: candidateStats.workflowFailures,
    polarity: "lower",
    regressionSeverity: "critical"
  }));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalNumericComparisonChange({
    id: "failure.waitingRuns",
    metric: "failure",
    label: "Waiting workflow runs",
    from: baselineStats.waitingRuns,
    to: candidateStats.waitingRuns,
    polarity: "lower",
    regressionSeverity: "warning"
  }));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalNumericComparisonChange({
    id: "judge.failedRequired",
    metric: "judge",
    label: "Failed required workflow judges",
    from: baselineStats.failedRequiredJudges,
    to: candidateStats.failedRequiredJudges,
    polarity: "lower",
    regressionSeverity: "critical"
  }));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalNumericComparisonChange({
    id: "judge.failed",
    metric: "judge",
    label: "Failed workflow judges",
    from: baselineStats.failedJudges,
    to: candidateStats.failedJudges,
    polarity: "lower"
  }));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalNumericComparisonChange({
    id: "score.overall",
    metric: "score",
    label: "Workflow eval score",
    from: baseline.score,
    to: candidate.score,
    polarity: "higher"
  }));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalNumericComparisonChange({
    id: "score.minimumCase",
    metric: "score",
    label: "Minimum workflow case score",
    from: baselineStats.minimumCaseScore,
    to: candidateStats.minimumCaseScore,
    polarity: "higher"
  }));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalNumericComparisonChange({
    id: "duration.averageMs",
    metric: "duration",
    label: "Average workflow duration ms",
    from: baselineStats.averageDurationMs,
    to: candidateStats.averageDurationMs,
    polarity: "lower",
    tolerance: options.durationToleranceMs ?? 25
  }));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalNumericComparisonChange({
    id: "trajectory.maxSupersteps",
    metric: "trajectory",
    label: "Max workflow supersteps",
    from: baselineStats.maxSupersteps,
    to: candidateStats.maxSupersteps,
    polarity: "lower"
  }));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalNumericComparisonChange({
    id: "trajectory.agentRuns",
    metric: "trajectory",
    label: "Workflow agent runs",
    from: baselineStats.agentRuns,
    to: candidateStats.agentRuns,
    polarity: "neutral"
  }));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalNumericComparisonChange({
    id: "trajectory.toolCalls",
    metric: "trajectory",
    label: "Workflow tool calls",
    from: baselineStats.toolCalls,
    to: candidateStats.toolCalls,
    polarity: "neutral"
  }));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalIdentityComparisonChange("identity.suiteFingerprint", "Suite fingerprint", baseline.suiteFingerprint, candidate.suiteFingerprint));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalIdentityComparisonChange("identity.workflowFingerprint", "Workflow fingerprint", baseline.workflowFingerprint, candidate.workflowFingerprint, "warning"));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalIdentityComparisonChange("lineage.suiteId", "Suite id", baseline.suiteId, candidate.suiteId, "warning"));
  addWorkflowEvalRunComparisonChange(changes, workflowEvalIdentityComparisonChange("lineage.workflowId", "Workflow id", baseline.workflowId, candidate.workflowId, "warning"));

  const improvements = changes.filter(workflowEvalComparisonChangeIsImprovement).length;
  const regressions = changes.filter(workflowEvalComparisonChangeIsRegression).length;
  const criticalRegressions = changes.filter((change) => workflowEvalComparisonChangeIsRegression(change) && change.severity === "critical").length;
  const status: WorkflowEvalRunComparisonDirection = regressions > 0
    ? "regressed"
    : improvements > 0
      ? "improved"
      : changes.length > 0
        ? "changed"
        : "unchanged";
  const summary = workflowEvalRunComparisonSummary(candidate.id, baseline.id, status, improvements, regressions, criticalRegressions);
  const fingerprint = stableFingerprint(cleanObject({
    baselineRecordId: baseline.id,
    candidateRecordId: candidate.id,
    baselineFingerprint: baseline.workflowFingerprint,
    candidateFingerprint: candidate.workflowFingerprint,
    status,
    changes: cloneJson(changes)
  }));
  return cleanObject({
    id: `wfeval_cmp_${fingerprint.slice(0, 16)}`,
    baselineRecordId: baseline.id,
    candidateRecordId: candidate.id,
    baselineSuiteId: baseline.suiteId,
    candidateSuiteId: candidate.suiteId,
    baselineWorkflowId: baseline.workflowId,
    candidateWorkflowId: candidate.workflowId,
    generatedAt,
    fingerprint,
    status,
    improvements,
    regressions,
    criticalRegressions,
    changes: cloneJson(changes),
    summary
  }) as unknown as WorkflowEvalRunComparison;
}

export function summarizeWorkflowEvalRunComparison(comparison: WorkflowEvalRunComparison): JsonObject {
  return cleanObject({
    id: comparison.id,
    baselineRecordId: comparison.baselineRecordId,
    candidateRecordId: comparison.candidateRecordId,
    baselineSuiteId: comparison.baselineSuiteId,
    candidateSuiteId: comparison.candidateSuiteId,
    baselineWorkflowId: comparison.baselineWorkflowId,
    candidateWorkflowId: comparison.candidateWorkflowId,
    generatedAt: comparison.generatedAt,
    fingerprint: comparison.fingerprint,
    status: comparison.status,
    improvements: comparison.improvements,
    regressions: comparison.regressions,
    criticalRegressions: comparison.criticalRegressions,
    changes: comparison.changes.slice(0, 12).map((change) => cleanObject({
      id: change.id,
      metric: change.metric,
      direction: change.direction,
      severity: change.severity,
      label: change.label,
      delta: change.delta,
      summary: change.summary
    })),
    summary: comparison.summary
  });
}

export function summarizeSimulationScenarioRecord(record: SimulationScenarioRecord): JsonObject {
  return cleanObject({
    id: record.id,
    scenarioId: record.scenarioId,
    version: record.version,
    fingerprint: record.fingerprint,
    name: record.name ?? record.scenario.name ?? record.scenarioId,
    description: record.description ?? record.scenario.description,
    turns: record.scenario.turns.length,
    judges: (record.scenario.judges ?? []).length + record.scenario.turns.reduce((count, turn) => count + (turn.judges?.length ?? 0), 0),
    personaId: record.scenario.persona?.id,
    tags: [...record.tags],
    createdAt: record.createdAt,
    authorId: record.authorId
  });
}

export function summarizeAppProofBundleRecord(record: AppProofBundleRecord): JsonObject {
  return cleanObject({
    id: record.id,
    bundleId: record.bundleId,
    version: record.version,
    fingerprint: record.fingerprint,
    proofId: record.proofId,
    artifactId: record.artifactId,
    artifactUri: record.artifactUri,
    passed: record.passed,
    stoppedEarly: record.stoppedEarly,
    evalSuites: record.evalSuites,
    workflowEvalSuites: appProofRecordWorkflowEvalSuites(record),
    simulations: record.simulations,
    evalCases: record.evidence.proof.summary.evalCases,
    workflowEvalCases: appProofSummaryNumber(record, "workflowEvalCases"),
    simulationTurns: record.evidence.proof.summary.simulationTurns,
    agentId: record.agentId,
    workflowId: record.workflowId,
    releaseId: record.releaseId,
    tags: [...record.tags],
    createdAt: record.createdAt,
    authorId: record.authorId
  });
}

export function compareAppProofBundles(
  baseline: AppProofBundleRecord,
  candidate: AppProofBundleRecord,
  options: AppProofBundleComparisonOptions = {}
): AppProofBundleComparison {
  const generatedAt = options.generatedAt ?? nowIso();
  const baselineSummary = baseline.evidence.proof.summary;
  const candidateSummary = candidate.evidence.proof.summary;
  const changes: AppProofBundleComparisonChange[] = [];

  addAppProofBundleComparisonChange(changes, appProofBooleanComparisonChange({
    id: "status.passed",
    metric: "status",
    label: "Proof pass status",
    from: baseline.passed,
    to: candidate.passed,
    preferred: true,
    regressionSeverity: "critical"
  }));
  addAppProofBundleComparisonChange(changes, appProofBooleanComparisonChange({
    id: "status.stoppedEarly",
    metric: "status",
    label: "Stopped early",
    from: baseline.stoppedEarly,
    to: candidate.stoppedEarly,
    preferred: false,
    regressionSeverity: "warning"
  }));
  addAppProofBundleComparisonChange(changes, appProofNumericComparisonChange({
    id: "coverage.evalSuites",
    metric: "coverage",
    label: "Eval suites",
    from: baseline.evalSuites,
    to: candidate.evalSuites,
    polarity: "higher"
  }));
  addAppProofBundleComparisonChange(changes, appProofNumericComparisonChange({
    id: "coverage.workflowEvalSuites",
    metric: "coverage",
    label: "Workflow eval suites",
    from: appProofRecordWorkflowEvalSuites(baseline),
    to: appProofRecordWorkflowEvalSuites(candidate),
    polarity: "higher"
  }));
  addAppProofBundleComparisonChange(changes, appProofNumericComparisonChange({
    id: "coverage.simulations",
    metric: "coverage",
    label: "Simulations",
    from: baseline.simulations,
    to: candidate.simulations,
    polarity: "higher"
  }));
  addAppProofBundleComparisonChange(changes, appProofNumericComparisonChange({
    id: "coverage.evalCases",
    metric: "coverage",
    label: "Eval cases",
    from: baselineSummary.evalCases,
    to: candidateSummary.evalCases,
    polarity: "higher"
  }));
  addAppProofBundleComparisonChange(changes, appProofNumericComparisonChange({
    id: "coverage.workflowEvalCases",
    metric: "coverage",
    label: "Workflow eval cases",
    from: appProofSummaryNumber(baseline, "workflowEvalCases"),
    to: appProofSummaryNumber(candidate, "workflowEvalCases"),
    polarity: "higher"
  }));
  addAppProofBundleComparisonChange(changes, appProofNumericComparisonChange({
    id: "coverage.simulationTurns",
    metric: "coverage",
    label: "Simulation turns",
    from: baselineSummary.simulationTurns,
    to: candidateSummary.simulationTurns,
    polarity: "higher"
  }));
  addAppProofBundleComparisonChange(changes, appProofNumericComparisonChange({
    id: "failure.evalSuites",
    metric: "failure",
    label: "Failed eval suites",
    from: baselineSummary.failedEvalSuites,
    to: candidateSummary.failedEvalSuites,
    polarity: "lower",
    regressionSeverity: "critical"
  }));
  addAppProofBundleComparisonChange(changes, appProofNumericComparisonChange({
    id: "failure.workflowEvalSuites",
    metric: "failure",
    label: "Failed workflow eval suites",
    from: appProofSummaryNumber(baseline, "failedWorkflowEvalSuites"),
    to: appProofSummaryNumber(candidate, "failedWorkflowEvalSuites"),
    polarity: "lower",
    regressionSeverity: "critical"
  }));
  addAppProofBundleComparisonChange(changes, appProofNumericComparisonChange({
    id: "failure.evalCases",
    metric: "failure",
    label: "Failed eval cases",
    from: baselineSummary.failedEvalCases,
    to: candidateSummary.failedEvalCases,
    polarity: "lower",
    regressionSeverity: "critical"
  }));
  addAppProofBundleComparisonChange(changes, appProofNumericComparisonChange({
    id: "failure.workflowEvalCases",
    metric: "failure",
    label: "Failed workflow eval cases",
    from: appProofSummaryNumber(baseline, "failedWorkflowEvalCases"),
    to: appProofSummaryNumber(candidate, "failedWorkflowEvalCases"),
    polarity: "lower",
    regressionSeverity: "critical"
  }));
  addAppProofBundleComparisonChange(changes, appProofNumericComparisonChange({
    id: "failure.simulations",
    metric: "failure",
    label: "Failed simulations",
    from: baselineSummary.failedSimulations,
    to: candidateSummary.failedSimulations,
    polarity: "lower",
    regressionSeverity: "critical"
  }));
  addAppProofBundleComparisonChange(changes, appProofNumericComparisonChange({
    id: "failure.simulationTurns",
    metric: "failure",
    label: "Failed simulation turns",
    from: baselineSummary.failedSimulationTurns,
    to: candidateSummary.failedSimulationTurns,
    polarity: "lower",
    regressionSeverity: "critical"
  }));
  addAppProofBundleComparisonChange(changes, appProofNumericComparisonChange({
    id: "score.evalAverage",
    metric: "score",
    label: "Average eval score",
    from: appProofAverageScore(baseline.evidence.proof.evalResults),
    to: appProofAverageScore(candidate.evidence.proof.evalResults),
    polarity: "higher"
  }));
  addAppProofBundleComparisonChange(changes, appProofNumericComparisonChange({
    id: "score.workflowEvalAverage",
    metric: "score",
    label: "Average workflow eval score",
    from: appProofAverageScore(baseline.evidence.proof.workflowEvalResults),
    to: appProofAverageScore(candidate.evidence.proof.workflowEvalResults),
    polarity: "higher"
  }));
  addAppProofBundleComparisonChange(changes, appProofNumericComparisonChange({
    id: "score.simulationAverage",
    metric: "score",
    label: "Average simulation score",
    from: appProofAverageScore(baseline.evidence.proof.simulationResults),
    to: appProofAverageScore(candidate.evidence.proof.simulationResults),
    polarity: "higher"
  }));
  addAppProofBundleComparisonChange(changes, appProofIdentityComparisonChange("identity.fingerprint", "Fingerprint", baseline.fingerprint, candidate.fingerprint));
  addAppProofBundleComparisonChange(changes, appProofIdentityComparisonChange("identity.proofId", "Proof id", baseline.proofId, candidate.proofId));
  addAppProofBundleComparisonChange(changes, appProofIdentityComparisonChange("identity.artifactId", "Artifact id", baseline.artifactId, candidate.artifactId));
  addAppProofBundleComparisonChange(changes, appProofIdentityComparisonChange("lineage.bundleId", "Bundle id", baseline.bundleId, candidate.bundleId, "warning"));
  addAppProofBundleComparisonChange(changes, appProofIdentityComparisonChange("lineage.releaseId", "Release id", baseline.releaseId, candidate.releaseId));

  const improvements = changes.filter(appProofComparisonChangeIsImprovement).length;
  const regressions = changes.filter(appProofComparisonChangeIsRegression).length;
  const criticalRegressions = changes.filter((change) => appProofComparisonChangeIsRegression(change) && change.severity === "critical").length;
  const status: AppProofBundleComparisonDirection = regressions > 0
    ? "regressed"
    : improvements > 0
      ? "improved"
      : changes.length > 0
        ? "changed"
        : "unchanged";
  const summary = appProofBundleComparisonSummary(candidate.id, baseline.id, status, improvements, regressions, criticalRegressions);
  const fingerprint = stableFingerprint(cleanObject({
    baselineFingerprint: baseline.fingerprint,
    candidateFingerprint: candidate.fingerprint,
    status,
    changes: cloneJson(changes)
  }));
  return cleanObject({
    id: `appproof_cmp_${fingerprint.slice(0, 16)}`,
    baselineBundleId: baseline.bundleId,
    candidateBundleId: candidate.bundleId,
    baselineRecordId: baseline.id,
    candidateRecordId: candidate.id,
    baselineVersion: baseline.version,
    candidateVersion: candidate.version,
    generatedAt,
    fingerprint,
    status,
    improvements,
    regressions,
    criticalRegressions,
    changes: cloneJson(changes),
    summary
  }) as unknown as AppProofBundleComparison;
}

export function summarizeAppProofBundleComparison(comparison: AppProofBundleComparison): JsonObject {
  return cleanObject({
    id: comparison.id,
    baselineBundleId: comparison.baselineBundleId,
    candidateBundleId: comparison.candidateBundleId,
    baselineRecordId: comparison.baselineRecordId,
    candidateRecordId: comparison.candidateRecordId,
    baselineVersion: comparison.baselineVersion,
    candidateVersion: comparison.candidateVersion,
    generatedAt: comparison.generatedAt,
    fingerprint: comparison.fingerprint,
    status: comparison.status,
    improvements: comparison.improvements,
    regressions: comparison.regressions,
    criticalRegressions: comparison.criticalRegressions,
    changes: comparison.changes.slice(0, 12).map((change) => cleanObject({
      id: change.id,
      metric: change.metric,
      direction: change.direction,
      severity: change.severity,
      label: change.label,
      delta: change.delta,
      summary: change.summary
    })),
    summary: comparison.summary
  });
}

export function createAppProofBundleDriftHistory(
  records: readonly AppProofBundleRecord[],
  options: AppProofBundleDriftHistoryOptions = {}
): AppProofBundleDriftHistory {
  const generatedAt = options.generatedAt ?? nowIso();
  const filtered = filterAppProofBundleRecords(records, cleanObject({
    bundleId: options.bundleId,
    proofId: options.proofId,
    agentId: options.agentId,
    workflowId: options.workflowId,
    releaseId: options.releaseId,
    tag: options.tag,
    tags: options.tags,
    passed: options.passed
  }) as unknown as AppProofBundleRecordFilter);
  const previousByBundle = new Map<string, AppProofBundleRecord>();
  const entries = sortedAppProofBundleRecords(filtered).map((record) => {
    const baseline = previousByBundle.get(record.bundleId);
    const comparison = baseline !== undefined ? compareAppProofBundles(baseline, record, { generatedAt }) : undefined;
    const alerts = comparison !== undefined ? appProofBundleDriftAlerts(comparison, options) : [];
    previousByBundle.set(record.bundleId, record);
    return cleanObject({
      recordId: record.id,
      bundleId: record.bundleId,
      proofId: record.proofId,
      version: record.version,
      createdAt: record.createdAt,
      passed: record.passed,
      stoppedEarly: record.stoppedEarly,
      agentId: record.agentId,
      workflowId: record.workflowId,
      releaseId: record.releaseId,
      comparison: comparison !== undefined ? cloneJson(comparison) : undefined,
      alerts: cloneJson(alerts)
    }) as unknown as AppProofBundleDriftHistoryEntry;
  });
  const limitedEntries = options.limit !== undefined ? entries.slice(-options.limit) : entries;
  const alerts = limitedEntries.flatMap((entry) => entry.alerts);
  const summary = appProofBundleDriftHistorySummary(limitedEntries, alerts);
  const fingerprint = stableFingerprint(cleanObject({
    generatedAt,
    entries: limitedEntries.map((entry) => cleanObject({
      recordId: entry.recordId,
      comparisonFingerprint: entry.comparison?.fingerprint,
      alerts: entry.alerts.map((alert) => alert.id)
    })),
    summary
  }));
  return cleanObject({
    id: `appproof_drift_${fingerprint.slice(0, 16)}`,
    generatedAt,
    fingerprint,
    entries: cloneJson(limitedEntries),
    alerts: cloneJson(alerts),
    summary
  }) as unknown as AppProofBundleDriftHistory;
}

export function summarizeAppProofBundleDriftHistory(history: AppProofBundleDriftHistory): JsonObject {
  return cleanObject({
    id: history.id,
    generatedAt: history.generatedAt,
    fingerprint: history.fingerprint,
    entries: history.entries.length,
    alerts: history.alerts.length,
    summary: history.summary,
    latest: history.entries.slice(-1).map((entry) => cleanObject({
      recordId: entry.recordId,
      bundleId: entry.bundleId,
      proofId: entry.proofId,
      version: entry.version,
      createdAt: entry.createdAt,
      passed: entry.passed,
      stoppedEarly: entry.stoppedEarly,
      agentId: entry.agentId,
      workflowId: entry.workflowId,
      releaseId: entry.releaseId,
      status: entry.comparison?.status,
      criticalRegressions: entry.comparison?.criticalRegressions
    })),
    alertItems: history.alerts.slice(-10).map((alert) => cleanObject({
      id: alert.id,
      kind: alert.kind,
      severity: alert.severity,
      bundleId: alert.bundleId,
      baselineRecordId: alert.baselineRecordId,
      candidateRecordId: alert.candidateRecordId,
      summary: alert.summary,
      changeIds: [...alert.changeIds]
    }))
  });
}

export function createAppProofBundleDriftAlertDeliveryPlan(
  history: AppProofBundleDriftHistory,
  options: AppProofBundleDriftAlertDeliveryPlanOptions = {}
): AppProofBundleDriftAlertDeliveryPlan {
  const generatedAt = options.generatedAt ?? nowIso();
  const cadence = options.cadence ?? "manual";
  const sinks = normalizeAppProofDriftAlertSinks(options);
  const entriesByRecord = new Map(history.entries.map((entry) => [entry.recordId, entry]));
  const deliveries: AppProofBundleDriftAlertDelivery[] = [];
  const suppressions: AppProofBundleDriftAlertSuppression[] = [];
  for (const alert of history.alerts) {
    const entry = entriesByRecord.get(alert.candidateRecordId);
    for (const sink of sinks) {
      const suppressionReason = appProofDriftAlertSuppressionReason(alert, entry, sink, options.minSeverity ?? "warning");
      if (suppressionReason !== undefined) {
        suppressions.push(appProofDriftAlertSuppression(alert, sink, suppressionReason));
        continue;
      }
      deliveries.push(appProofDriftAlertDelivery(alert, sink, entry, cadence, generatedAt));
    }
  }
  const limitedDeliveries = options.maxDeliveries !== undefined && options.maxDeliveries > 0
    ? deliveries.slice(0, options.maxDeliveries)
    : deliveries;
  const summary = appProofDriftAlertDeliverySummary(history, sinks, limitedDeliveries, suppressions);
  const fingerprint = stableFingerprint(cleanObject({
    historyFingerprint: history.fingerprint,
    sinks: sinks.map((sink) => appProofDriftAlertSinkFingerprintShape(sink)),
    cadence,
    deliveries: limitedDeliveries.map((delivery) => delivery.dedupeKey),
    suppressions: suppressions.map((suppression) => `${suppression.sinkId}:${suppression.alertId}:${suppression.reason}`),
    summary
  }));
  return cleanObject({
    id: `appproof_alert_plan_${fingerprint.slice(0, 16)}`,
    generatedAt,
    fingerprint,
    historyId: history.id,
    cadence,
    sinks: cloneJson(sinks),
    deliveries: cloneJson(limitedDeliveries),
    suppressions: cloneJson(suppressions),
    summary
  }) as unknown as AppProofBundleDriftAlertDeliveryPlan;
}

export function summarizeAppProofBundleDriftAlertDeliveryPlan(plan: AppProofBundleDriftAlertDeliveryPlan): JsonObject {
  return cleanObject({
    id: plan.id,
    generatedAt: plan.generatedAt,
    fingerprint: plan.fingerprint,
    historyId: plan.historyId,
    cadence: plan.cadence,
    sinks: plan.sinks.length,
    deliveries: plan.deliveries.length,
    suppressions: plan.suppressions.length,
    summary: plan.summary,
    topDeliveries: plan.deliveries.slice(0, 10).map((delivery) => cleanObject({
      id: delivery.id,
      sinkId: delivery.sinkId,
      sinkKind: delivery.sinkKind,
      severity: delivery.severity,
      alertKind: delivery.alertKind,
      bundleId: delivery.bundleId,
      candidateRecordId: delivery.candidateRecordId,
      title: delivery.title
    }))
  });
}

export function formatAppProofBundleDriftAlertDeliveryPlan(plan: AppProofBundleDriftAlertDeliveryPlan): string {
  return [
    `Omega app proof drift alert delivery plan: ${plan.deliveries.length} deliveries, ${plan.suppressions.length} suppressed`,
    `History: ${plan.historyId}`,
    `Cadence: ${plan.cadence}`,
    `Sinks: ${plan.sinks.map((sink) => `${sink.id}:${sink.kind}`).join(", ") || "none"}`,
    ...plan.deliveries.slice(0, 12).map((delivery) =>
      `- ${delivery.severity.toUpperCase()} ${delivery.sinkKind} ${delivery.bundleId}/${delivery.candidateRecordId}: ${delivery.title}`
    )
  ].join("\n");
}

/**
 * Validates an eval suite and returns the SHA-256 of its canonical JSON (keys sorted).
 *
 * @param suite - The suite.
 * @returns The hex fingerprint.
 * @throws Error - When the suite is invalid.
 */
export function evalSuiteFingerprint(suite: EvalSuite): string {
  assertEvalSuite(suite);
  return stableFingerprint(cloneJson(suite));
}

export function workflowEvalSuiteFingerprint(suite: WorkflowEvalSuite): string {
  assertWorkflowEvalSuite(suite);
  return stableFingerprint(cloneJson(suite));
}

export function simulationScenarioFingerprint(scenario: SimulationScenario): string {
  assertSimulationScenario(scenario);
  return stableFingerprint(cloneJson(scenario));
}

export function appProofBundleFingerprint(evidence: OmegaAppProofReleaseEvidence): string {
  assertAppProofBundleEvidence(evidence);
  return stableFingerprint(cloneJson(evidence));
}

/**
 * @param agent - An agent spec.
 * @returns The SHA-256 of the spec's canonical JSON (keys sorted), as hex.
 */
export function agentEvalFingerprint(agent: AgentSpec): string {
  return stableFingerprint(cloneJson(agent));
}

/**
 * @param workflow - A workflow.
 * @returns The SHA-256 of the workflow's canonical JSON (keys sorted), as hex.
 */
export function workflowEvalWorkflowFingerprint(workflow: AgentWorkflow): string {
  return stableFingerprint(cloneJson(workflow));
}

/**
 * Builds the next version record for an eval suite, given the versions that exist. It stores nothing;
 * `EvalRegistry.saveSuite` calls it.
 *
 * @param input - The suite and its filing details.
 * @param existing - Records already saved.
 * @returns A new record, or the latest existing one when the content is unchanged and `forceNewVersion`
 * is not set.
 * @throws Error - When the suite is invalid.
 */
export async function createEvalSuiteRecord(input: EvalSuiteRecordCreateInput, existing: readonly EvalSuiteRecord[]): Promise<EvalSuiteRecord> {
  return createEvalSuiteRecordSync(input, existing);
}

// In-memory saves must allocate and insert without yielding; public constructors keep their async API.
function createEvalSuiteRecordSync(input: EvalSuiteRecordCreateInput, existing: readonly EvalSuiteRecord[]): EvalSuiteRecord {
  assertEvalSuite(input.suite);
  const suiteId = normalizeSuiteId(input.suiteId ?? input.suite.id, input.suite.id);
  const fingerprint = evalSuiteFingerprint(input.suite);
  const previous = latestEvalSuiteRecord(existing, suiteId);
  if (!input.forceNewVersion && previous?.fingerprint === fingerprint) {
    return previous;
  }
  const version = previous === undefined ? 1 : previous.version + 1;
  const id = `evalsuite_${stableFingerprint(cleanObject({ suiteId, version, fingerprint })).slice(0, 16)}`;
  return cleanObject({
    id,
    suiteId,
    version,
    fingerprint,
    name: input.suite.name,
    description: input.suite.description,
    suite: cloneJson(input.suite),
    tags: uniqueStrings(input.tags ?? []),
    createdAt: nowIso(),
    authorId: input.authorId,
    previousVersionId: input.previousVersionId ?? previous?.id,
    metadata: input.metadata
  }) as unknown as EvalSuiteRecord;
}

/**
 * Builds a run record from a suite result. It stores nothing; `EvalRegistry.recordRun` calls it.
 *
 * @param input - The suite, agent and result.
 * @returns The record.
 * @throws Error - When the suite is invalid.
 */
export function createEvalRunRecord(input: EvalRunRecordInput): EvalRunRecord {
  assertEvalSuite(input.suite);
  const suiteId = input.suiteRecord?.suiteId ?? normalizeSuiteId(input.suite.id, input.suite.id);
  const suiteFingerprint = input.suiteRecord?.fingerprint ?? evalSuiteFingerprint(input.suite);
  const agentFingerprint = agentEvalFingerprint(input.agent);
  const createdAt = nowIso();
  const summary = summarizeEvalSuiteResult(input.result);
  const traceIds = uniqueStrings(input.result.caseResults.map((caseResult) => caseResult.traceId));
  const id = `evalrun_${stableFingerprint(cleanObject({
    suiteId,
    suiteFingerprint,
    agentId: input.agent.id,
    agentFingerprint,
    resultId: input.result.id,
    traceIds,
    createdAt
  })).slice(0, 16)}`;
  return cleanObject({
    id,
    suiteId,
    suiteRecordId: input.suiteRecord?.id,
    suiteVersion: input.suiteRecord?.version,
    suiteFingerprint,
    agentId: input.agent.id,
    agentName: input.agent.name,
    agentModel: input.agent.model,
    agentVersion: input.agent.version,
    agentFingerprint,
    label: input.label,
    passed: input.result.passed,
    score: input.result.score,
    passedCases: input.result.passedCases,
    failedCases: input.result.failedCases,
    traceIds,
    createdAt,
    result: cloneJson(input.result),
    summary,
    metadata: input.metadata
  }) as unknown as EvalRunRecord;
}

export async function createWorkflowEvalSuiteRecord(
  input: WorkflowEvalSuiteRecordCreateInput,
  existing: readonly WorkflowEvalSuiteRecord[]
): Promise<WorkflowEvalSuiteRecord> {
  return createWorkflowEvalSuiteRecordSync(input, existing);
}

function createWorkflowEvalSuiteRecordSync(
  input: WorkflowEvalSuiteRecordCreateInput,
  existing: readonly WorkflowEvalSuiteRecord[]
): WorkflowEvalSuiteRecord {
  assertWorkflowEvalSuite(input.suite);
  const suiteId = normalizeSuiteId(input.suiteId ?? input.suite.id, input.suite.id);
  const fingerprint = workflowEvalSuiteFingerprint(input.suite);
  const previous = latestWorkflowEvalSuiteRecord(existing, suiteId);
  if (!input.forceNewVersion && previous?.fingerprint === fingerprint) {
    return previous;
  }
  const version = previous === undefined ? 1 : previous.version + 1;
  const id = `wfevalsuite_${stableFingerprint(cleanObject({ suiteId, version, fingerprint })).slice(0, 16)}`;
  return cleanObject({
    id,
    suiteId,
    version,
    fingerprint,
    name: input.suite.name,
    description: input.suite.description,
    suite: cloneJson(input.suite),
    tags: uniqueStrings(input.tags ?? []),
    createdAt: nowIso(),
    authorId: input.authorId,
    previousVersionId: input.previousVersionId ?? previous?.id,
    metadata: input.metadata
  }) as unknown as WorkflowEvalSuiteRecord;
}

export function createWorkflowEvalRunRecord(input: WorkflowEvalRunRecordInput): WorkflowEvalRunRecord {
  assertWorkflowEvalSuite(input.suite);
  const suiteId = input.suiteRecord?.suiteId ?? normalizeSuiteId(input.suite.id, input.suite.id);
  const suiteFingerprint = input.suiteRecord?.fingerprint ?? workflowEvalSuiteFingerprint(input.suite);
  const workflowFingerprint = workflowEvalWorkflowFingerprint(input.workflow);
  const createdAt = nowIso();
  const summary = summarizeWorkflowEvalSuiteResult(input.result);
  const traceIds = uniqueStrings(input.result.caseResults.map((caseResult) => caseResult.traceId));
  const workflowRunIds = uniqueStrings(input.result.caseResults.map((caseResult) => caseResult.workflowRunId));
  const agents = uniqueAgentRefs(input.agents ?? []);
  const id = `wfevalrun_${stableFingerprint(cleanObject({
    suiteId,
    suiteFingerprint,
    workflowId: input.workflow.id,
    workflowFingerprint,
    agentIds: agents.map((agent) => agent.id),
    resultId: input.result.id,
    traceIds,
    workflowRunIds,
    createdAt
  })).slice(0, 16)}`;
  return cleanObject({
    id,
    suiteId,
    suiteRecordId: input.suiteRecord?.id,
    suiteVersion: input.suiteRecord?.version,
    suiteFingerprint,
    workflowId: input.workflow.id,
    workflowName: input.workflow.name,
    workflowFingerprint,
    agents,
    label: input.label,
    passed: input.result.passed,
    score: input.result.score,
    passedCases: input.result.passedCases,
    failedCases: input.result.failedCases,
    traceIds,
    workflowRunIds,
    createdAt,
    result: cloneJson(input.result),
    summary,
    metadata: input.metadata
  }) as unknown as WorkflowEvalRunRecord;
}

export async function createSimulationScenarioRecord(
  input: SimulationScenarioRecordCreateInput,
  existing: readonly SimulationScenarioRecord[]
): Promise<SimulationScenarioRecord> {
  return createSimulationScenarioRecordSync(input, existing);
}

function createSimulationScenarioRecordSync(
  input: SimulationScenarioRecordCreateInput,
  existing: readonly SimulationScenarioRecord[]
): SimulationScenarioRecord {
  assertSimulationScenario(input.scenario);
  const scenarioId = normalizeSuiteId(input.scenarioId ?? input.scenario.id, input.scenario.id);
  const fingerprint = simulationScenarioFingerprint(input.scenario);
  const previous = latestSimulationScenarioRecord(existing, scenarioId);
  if (!input.forceNewVersion && previous?.fingerprint === fingerprint) {
    return previous;
  }
  const version = previous === undefined ? 1 : previous.version + 1;
  const id = `simscenario_${stableFingerprint(cleanObject({ scenarioId, version, fingerprint })).slice(0, 16)}`;
  return cleanObject({
    id,
    scenarioId,
    version,
    fingerprint,
    name: input.scenario.name,
    description: input.scenario.description,
    scenario: cloneJson(input.scenario),
    tags: uniqueStrings(input.tags ?? []),
    createdAt: nowIso(),
    authorId: input.authorId,
    previousVersionId: input.previousVersionId ?? previous?.id,
    metadata: input.metadata
  }) as unknown as SimulationScenarioRecord;
}

export async function createAppProofBundleRecord(
  input: AppProofBundleRecordCreateInput,
  existing: readonly AppProofBundleRecord[]
): Promise<AppProofBundleRecord> {
  return createAppProofBundleRecordSync(input, existing);
}

function createAppProofBundleRecordSync(
  input: AppProofBundleRecordCreateInput,
  existing: readonly AppProofBundleRecord[]
): AppProofBundleRecord {
  assertAppProofBundleEvidence(input.evidence);
  const proofMetadata = input.evidence.proof.metadata;
  const metadata = input.metadata;
  const agentId = ownField(input, "agentId") ?? jsonString(proofMetadata == null ? undefined : ownField(proofMetadata, "agentId")) ?? jsonString(metadata == null ? undefined : ownField(metadata, "agentId"));
  const workflowId = input.workflowId ?? jsonString(proofMetadata?.workflowId) ?? jsonString(metadata?.workflowId);
  const releaseId = input.releaseId ?? jsonString(proofMetadata?.releaseId) ?? jsonString(metadata?.releaseId);
  const bundleId = normalizeSuiteId(
    input.bundleId ?? jsonString(proofMetadata?.bundleId) ?? jsonString(metadata?.bundleId) ?? agentId ?? input.evidence.proof.id,
    input.evidence.proof.id
  );
  const fingerprint = appProofBundleFingerprint(input.evidence);
  const previous = latestAppProofBundleRecord(existing, bundleId);
  if (!input.forceNewVersion && previous?.fingerprint === fingerprint) {
    return previous;
  }
  const version = previous === undefined ? 1 : previous.version + 1;
  const id = `appproof_${stableFingerprint(cleanObject({ bundleId, version, fingerprint })).slice(0, 16)}`;
  return cleanObject({
    id,
    bundleId,
    version,
    fingerprint,
    proofId: input.evidence.proof.id,
    artifactId: input.evidence.artifact.id,
    artifactUri: input.evidence.artifact.uri,
    passed: input.evidence.proof.passed,
    stoppedEarly: input.evidence.proof.stoppedEarly,
    evalSuites: input.evidence.proof.summary.evalSuites,
    workflowEvalSuites: input.evidence.proof.summary.workflowEvalSuites ?? input.evidence.workflowEvalResults.length,
    simulations: input.evidence.proof.summary.simulations,
    agentId,
    workflowId,
    releaseId,
    evidence: cloneJson(input.evidence),
    tags: uniqueStrings(input.tags ?? []),
    createdAt: nowIso(),
    authorId: input.authorId,
    previousVersionId: input.previousVersionId ?? previous?.id,
    metadata
  }) as unknown as AppProofBundleRecord;
}

export function latestEvalSuiteRecord(records: readonly EvalSuiteRecord[], suiteId: string): EvalSuiteRecord | undefined {
  return sortedEvalSuiteRecords(records.filter((record) => record.suiteId === suiteId)).at(-1);
}

export function latestWorkflowEvalSuiteRecord(records: readonly WorkflowEvalSuiteRecord[], suiteId: string): WorkflowEvalSuiteRecord | undefined {
  return sortedWorkflowEvalSuiteRecords(records.filter((record) => record.suiteId === suiteId)).at(-1);
}

export function latestSimulationScenarioRecord(records: readonly SimulationScenarioRecord[], scenarioId: string): SimulationScenarioRecord | undefined {
  return sortedSimulationScenarioRecords(records.filter((record) => record.scenarioId === scenarioId)).at(-1);
}

export function latestAppProofBundleRecord(records: readonly AppProofBundleRecord[], bundleId: string): AppProofBundleRecord | undefined {
  return sortedAppProofBundleRecords(records.filter((record) => record.bundleId === bundleId)).at(-1);
}

export function filterEvalSuiteRecords(records: readonly EvalSuiteRecord[], filter?: EvalSuiteRecordFilter | string): EvalSuiteRecord[] {
  const normalized = typeof filter === "string" ? { suiteId: filter } : (filter ?? {});
  const tags = uniqueStrings([...(normalized.tags ?? []), ...(normalized.tag ? [normalized.tag] : [])]);
  const filtered = sortedEvalSuiteRecords(records).filter((record) => {
    if (normalized.suiteId !== undefined && record.suiteId !== normalizeSuiteId(normalized.suiteId, normalized.suiteId)) {
      return false;
    }
    return tags.every((tag) => record.tags.includes(tag));
  });
  return normalized.limit !== undefined ? filtered.slice(-normalized.limit) : filtered;
}

export function filterWorkflowEvalSuiteRecords(
  records: readonly WorkflowEvalSuiteRecord[],
  filter?: WorkflowEvalSuiteRecordFilter | string
): WorkflowEvalSuiteRecord[] {
  const normalized = typeof filter === "string" ? { suiteId: filter } : (filter ?? {});
  const tags = uniqueStrings([...(normalized.tags ?? []), ...(normalized.tag ? [normalized.tag] : [])]);
  const filtered = sortedWorkflowEvalSuiteRecords(records).filter((record) => {
    if (normalized.suiteId !== undefined && record.suiteId !== normalizeSuiteId(normalized.suiteId, normalized.suiteId)) {
      return false;
    }
    return tags.every((tag) => record.tags.includes(tag));
  });
  return normalized.limit !== undefined ? filtered.slice(-normalized.limit) : filtered;
}

export function filterEvalRunRecords(records: readonly EvalRunRecord[], filter?: EvalRunRecordFilter | string): EvalRunRecord[] {
  const normalized = typeof filter === "string" ? { suiteId: filter } : (filter ?? {});
  const filtered = sortedEvalRunRecords(records).filter((record) => {
    if (normalized.suiteId !== undefined && record.suiteId !== normalizeSuiteId(normalized.suiteId, normalized.suiteId)) {
      return false;
    }
    if (normalized.suiteRecordId !== undefined && record.suiteRecordId !== normalized.suiteRecordId) {
      return false;
    }
    if (normalized.agentId !== undefined && record.agentId !== normalized.agentId) {
      return false;
    }
    if (normalized.passed !== undefined && record.passed !== normalized.passed) {
      return false;
    }
    return true;
  });
  return normalized.limit !== undefined ? filtered.slice(-normalized.limit) : filtered;
}

export function filterWorkflowEvalRunRecords(
  records: readonly WorkflowEvalRunRecord[],
  filter?: WorkflowEvalRunRecordFilter | string
): WorkflowEvalRunRecord[] {
  const normalized = typeof filter === "string" ? { suiteId: filter } : (filter ?? {});
  const filtered = sortedWorkflowEvalRunRecords(records).filter((record) => {
    if (normalized.suiteId !== undefined && record.suiteId !== normalizeSuiteId(normalized.suiteId, normalized.suiteId)) {
      return false;
    }
    if (normalized.suiteRecordId !== undefined && record.suiteRecordId !== normalized.suiteRecordId) {
      return false;
    }
    if (normalized.workflowId !== undefined && record.workflowId !== normalized.workflowId) {
      return false;
    }
    if (normalized.passed !== undefined && record.passed !== normalized.passed) {
      return false;
    }
    return true;
  });
  return normalized.limit !== undefined ? filtered.slice(-normalized.limit) : filtered;
}

export function filterSimulationScenarioRecords(
  records: readonly SimulationScenarioRecord[],
  filter?: SimulationScenarioRecordFilter | string
): SimulationScenarioRecord[] {
  const normalized = typeof filter === "string" ? { scenarioId: filter } : (filter ?? {});
  const tags = uniqueStrings([...(normalized.tags ?? []), ...(normalized.tag ? [normalized.tag] : [])]);
  const filtered = sortedSimulationScenarioRecords(records).filter((record) => {
    if (normalized.scenarioId !== undefined && record.scenarioId !== normalizeSuiteId(normalized.scenarioId, normalized.scenarioId)) {
      return false;
    }
    return tags.every((tag) => record.tags.includes(tag));
  });
  return normalized.limit !== undefined ? filtered.slice(-normalized.limit) : filtered;
}

export function filterAppProofBundleRecords(
  records: readonly AppProofBundleRecord[],
  filter?: AppProofBundleRecordFilter | string
): AppProofBundleRecord[] {
  const normalized = typeof filter === "string" ? { bundleId: filter } : (filter ?? {});
  const tags = uniqueStrings([...(normalized.tags ?? []), ...(normalized.tag ? [normalized.tag] : [])]);
  const filtered = sortedAppProofBundleRecords(records).filter((record) => {
    if (normalized.bundleId !== undefined && record.bundleId !== normalizeSuiteId(normalized.bundleId, normalized.bundleId)) {
      return false;
    }
    if (normalized.proofId !== undefined && record.proofId !== normalized.proofId) {
      return false;
    }
    if (normalized.agentId !== undefined && record.agentId !== normalized.agentId) {
      return false;
    }
    if (normalized.workflowId !== undefined && record.workflowId !== normalized.workflowId) {
      return false;
    }
    if (normalized.releaseId !== undefined && record.releaseId !== normalized.releaseId) {
      return false;
    }
    if (normalized.passed !== undefined && record.passed !== normalized.passed) {
      return false;
    }
    return tags.every((tag) => record.tags.includes(tag));
  });
  return normalized.limit !== undefined ? filtered.slice(-normalized.limit) : filtered;
}

export function sortedEvalSuiteRecords<T extends EvalSuiteRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) => {
    if (left.suiteId !== right.suiteId) {
      return left.suiteId.localeCompare(right.suiteId);
    }
    if (left.version !== right.version) {
      return left.version - right.version;
    }
    return left.createdAt.localeCompare(right.createdAt);
  });
}

export function sortedEvalRunRecords<T extends EvalRunRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export function sortedWorkflowEvalSuiteRecords<T extends WorkflowEvalSuiteRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) => {
    if (left.suiteId !== right.suiteId) {
      return left.suiteId.localeCompare(right.suiteId);
    }
    if (left.version !== right.version) {
      return left.version - right.version;
    }
    return left.createdAt.localeCompare(right.createdAt);
  });
}

export function sortedWorkflowEvalRunRecords<T extends WorkflowEvalRunRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export function sortedSimulationScenarioRecords<T extends SimulationScenarioRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) => {
    if (left.scenarioId !== right.scenarioId) {
      return left.scenarioId.localeCompare(right.scenarioId);
    }
    if (left.version !== right.version) {
      return left.version - right.version;
    }
    return left.createdAt.localeCompare(right.createdAt);
  });
}

export function sortedAppProofBundleRecords<T extends AppProofBundleRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) => {
    if (left.bundleId !== right.bundleId) {
      return left.bundleId.localeCompare(right.bundleId);
    }
    if (left.version !== right.version) {
      return left.version - right.version;
    }
    return left.createdAt.localeCompare(right.createdAt);
  });
}

export function isEvalSuiteRecord(value: unknown): value is EvalSuiteRecord {
  return (
    isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.suiteId === "string" &&
    typeof value.version === "number" &&
    typeof value.fingerprint === "string" &&
    isJsonObject(value.suite) &&
    Array.isArray(value.tags) &&
    typeof value.createdAt === "string"
  );
}

export function isEvalRunRecord(value: unknown): value is EvalRunRecord {
  return (
    isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.suiteId === "string" &&
    typeof value.suiteFingerprint === "string" &&
    typeof value.agentId === "string" &&
    typeof value.agentModel === "string" &&
    typeof value.agentFingerprint === "string" &&
    typeof value.passed === "boolean" &&
    typeof value.score === "number" &&
    typeof value.passedCases === "number" &&
    typeof value.failedCases === "number" &&
    Array.isArray(value.traceIds) &&
    typeof value.createdAt === "string" &&
    isJsonObject(value.result) &&
    isJsonObject(value.summary)
  );
}

export function isWorkflowEvalSuiteRecord(value: unknown): value is WorkflowEvalSuiteRecord {
  return (
    isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.suiteId === "string" &&
    typeof value.version === "number" &&
    typeof value.fingerprint === "string" &&
    isJsonObject(value.suite) &&
    Array.isArray(value.tags) &&
    typeof value.createdAt === "string"
  );
}

export function isWorkflowEvalRunRecord(value: unknown): value is WorkflowEvalRunRecord {
  return (
    isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.suiteId === "string" &&
    typeof value.suiteFingerprint === "string" &&
    typeof value.workflowId === "string" &&
    typeof value.workflowFingerprint === "string" &&
    Array.isArray(value.agents) &&
    typeof value.passed === "boolean" &&
    typeof value.score === "number" &&
    typeof value.passedCases === "number" &&
    typeof value.failedCases === "number" &&
    Array.isArray(value.traceIds) &&
    Array.isArray(value.workflowRunIds) &&
    typeof value.createdAt === "string" &&
    isJsonObject(value.result) &&
    isJsonObject(value.summary)
  );
}

export function isSimulationScenarioRecord(value: unknown): value is SimulationScenarioRecord {
  return (
    isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.scenarioId === "string" &&
    typeof value.version === "number" &&
    typeof value.fingerprint === "string" &&
    isJsonObject(value.scenario) &&
    Array.isArray(value.tags) &&
    typeof value.createdAt === "string"
  );
}

export function isAppProofBundleRecord(value: unknown): value is AppProofBundleRecord {
  return (
    isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.bundleId === "string" &&
    typeof value.version === "number" &&
    typeof value.fingerprint === "string" &&
    typeof value.proofId === "string" &&
    typeof value.artifactId === "string" &&
    typeof value.passed === "boolean" &&
    typeof value.stoppedEarly === "boolean" &&
    typeof value.evalSuites === "number" &&
    (value.workflowEvalSuites === undefined || typeof value.workflowEvalSuites === "number") &&
    typeof value.simulations === "number" &&
    isAppProofBundleEvidence(value.evidence) &&
    Array.isArray(value.tags) &&
    typeof value.createdAt === "string"
  );
}

export function normalizePersistedAppProofBundleRecord(value: unknown): unknown {
  if (!isJsonObject(value)) {
    return value;
  }
  const evidence = normalizePersistedAppProofBundleEvidence(value.evidence);
  if (!isJsonObject(evidence)) {
    return value;
  }
  return cleanObject({
    ...value,
    workflowEvalSuites: typeof value.workflowEvalSuites === "number"
      ? value.workflowEvalSuites
      : appProofWorkflowEvalResultsLength(evidence),
    evidence
  });
}

function normalizePersistedAppProofBundleEvidence(value: unknown): unknown {
  if (!isJsonObject(value) || !isJsonObject(value.proof)) {
    return value;
  }
  const proof = value.proof;
  const evalResults = Array.isArray(value.evalResults)
    ? value.evalResults
    : Array.isArray(proof.evalResults)
      ? proof.evalResults
      : [];
  const workflowEvalResults = Array.isArray(value.workflowEvalResults)
    ? value.workflowEvalResults
    : Array.isArray(proof.workflowEvalResults)
      ? proof.workflowEvalResults
      : [];
  const proofWorkflowEvalResults = Array.isArray(proof.workflowEvalResults)
    ? proof.workflowEvalResults
    : workflowEvalResults;
  const simulationResults = Array.isArray(value.simulationResults)
    ? value.simulationResults
    : Array.isArray(proof.simulationResults)
      ? proof.simulationResults
      : [];
  return cleanObject({
    ...value,
    proof: {
      ...proof,
      evalResults: Array.isArray(proof.evalResults) ? proof.evalResults : evalResults,
      workflowEvalResults: proofWorkflowEvalResults,
      simulationResults: Array.isArray(proof.simulationResults) ? proof.simulationResults : simulationResults
    },
    evalResults,
    workflowEvalResults,
    simulationResults
  });
}

function appProofWorkflowEvalResultsLength(evidence: JsonObject): number {
  return Array.isArray(evidence.workflowEvalResults) ? evidence.workflowEvalResults.length : 0;
}

export function assertAppProofBundleEvidence(value: unknown): asserts value is OmegaAppProofReleaseEvidence {
  if (!isAppProofBundleEvidence(value)) {
    throw new Error("App proof bundle evidence must include proof, artifact, evalResults, workflowEvalResults, and simulationResults.");
  }
}

function isAppProofBundleEvidence(value: unknown): value is OmegaAppProofReleaseEvidence {
  if (!isJsonObject(value) || !isJsonObject(value.proof) || !isJsonObject(value.artifact)) {
    return false;
  }
  const proof = value.proof;
  const artifact = value.artifact;
  return (
    typeof proof.id === "string" &&
    proof.kind === "omega_app_proof" &&
    typeof proof.passed === "boolean" &&
    typeof proof.stoppedEarly === "boolean" &&
    isJsonObject(proof.summary) &&
    Array.isArray(proof.evalResults) &&
    Array.isArray(proof.workflowEvalResults) &&
    Array.isArray(proof.simulationResults) &&
    typeof artifact.id === "string" &&
    typeof artifact.kind === "string" &&
    Array.isArray(value.evalResults) &&
    Array.isArray(value.workflowEvalResults) &&
    Array.isArray(value.simulationResults)
  );
}

interface WorkflowEvalRunStats {
  readonly totalCases: number;
  readonly failedJudges: number;
  readonly failedRequiredJudges: number;
  readonly workflowFailures: number;
  readonly waitingRuns: number;
  readonly minimumCaseScore: number | undefined;
  readonly averageDurationMs: number | undefined;
  readonly maxSupersteps: number;
  readonly agentRuns: number;
  readonly toolCalls: number;
}

function workflowEvalRunStats(record: WorkflowEvalRunRecord): WorkflowEvalRunStats {
  const cases = record.result.caseResults;
  const judgeResults = cases.flatMap((caseResult) => caseResult.judgeResults);
  const durations = cases
    .map((caseResult) => workflowEvalCaseDurationMs(caseResult))
    .filter((value): value is number => value !== undefined);
  const scores = cases.map((caseResult) => caseResult.score).filter(Number.isFinite);
  return {
    totalCases: cases.length,
    failedJudges: judgeResults.filter((judge) => !judge.passed).length,
    failedRequiredJudges: judgeResults.filter((judge) => judge.required && !judge.passed).length,
    workflowFailures: cases.filter((caseResult) => caseResult.output.status === "failed").length,
    waitingRuns: cases.filter((caseResult) => caseResult.output.status === "waiting").length,
    minimumCaseScore: scores.length > 0 ? roundEvalComparisonMetric(Math.min(...scores)) : undefined,
    averageDurationMs: durations.length > 0 ? roundEvalComparisonMetric(durations.reduce((sum, value) => sum + value, 0) / durations.length) : undefined,
    maxSupersteps: Math.max(0, ...cases.map((caseResult) => caseResult.output.supersteps)),
    agentRuns: cases.reduce((sum, caseResult) => sum + caseResult.output.steps.filter((step) => step.runtimeRunId !== undefined).length, 0),
    toolCalls: cases.reduce((sum, caseResult) => sum + caseResult.output.steps.filter((step) => step.toolResult !== undefined).length, 0)
  };
}

function workflowEvalCaseDurationMs(caseResult: WorkflowEvalRunRecord["result"]["caseResults"][number]): number | undefined {
  const startedAt = Date.parse(caseResult.output.startedAt);
  const endedAt = Date.parse(caseResult.output.endedAt);
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt)) {
    return undefined;
  }
  return Math.max(0, endedAt - startedAt);
}

function workflowEvalBooleanComparisonChange(input: {
  readonly id: string;
  readonly metric: WorkflowEvalRunComparisonMetric;
  readonly label: string;
  readonly from: boolean;
  readonly to: boolean;
  readonly preferred: boolean;
  readonly regressionSeverity: WorkflowEvalRunComparisonSeverity;
}): WorkflowEvalRunComparisonChange | undefined {
  if (input.from === input.to) {
    return undefined;
  }
  const direction: WorkflowEvalRunComparisonDirection = input.to === input.preferred ? "improved" : "regressed";
  return workflowEvalComparisonChange({
    id: input.id,
    metric: input.metric,
    label: input.label,
    from: input.from,
    to: input.to,
    direction,
    severity: direction === "regressed" ? input.regressionSeverity : "info",
    summary: `${input.label} changed from ${comparisonValueLabel(input.from)} to ${comparisonValueLabel(input.to)}.`
  });
}

function workflowEvalNumericComparisonChange(input: {
  readonly id: string;
  readonly metric: WorkflowEvalRunComparisonMetric;
  readonly label: string;
  readonly from: number | undefined;
  readonly to: number | undefined;
  readonly polarity: "higher" | "lower" | "neutral";
  readonly regressionSeverity?: WorkflowEvalRunComparisonSeverity;
  readonly tolerance?: number;
}): WorkflowEvalRunComparisonChange | undefined {
  if (input.from === undefined && input.to === undefined) {
    return undefined;
  }
  if (input.from === input.to) {
    return undefined;
  }
  const delta = input.from !== undefined && input.to !== undefined ? roundEvalComparisonMetric(input.to - input.from) : undefined;
  if (delta !== undefined && Math.abs(delta) <= (input.tolerance ?? 0)) {
    return undefined;
  }
  const direction = evalComparisonNumericDirection(input.from, input.to, input.polarity);
  return workflowEvalComparisonChange({
    id: input.id,
    metric: input.metric,
    label: input.label,
    from: input.from,
    to: input.to,
    delta,
    direction,
    severity: direction === "regressed" ? input.regressionSeverity ?? "warning" : "info",
    summary: evalComparisonMetricSummary(input.label, input.from, input.to, delta, direction)
  });
}

function workflowEvalIdentityComparisonChange(
  id: string,
  label: string,
  from: string | undefined,
  to: string | undefined,
  severity: WorkflowEvalRunComparisonSeverity = "info"
): WorkflowEvalRunComparisonChange | undefined {
  if (from === to) {
    return undefined;
  }
  return workflowEvalComparisonChange({
    id,
    metric: id.startsWith("lineage.") ? "lineage" : "identity",
    label,
    from,
    to,
    direction: "changed",
    severity,
    summary: `${label} changed from ${comparisonValueLabel(from)} to ${comparisonValueLabel(to)}.`
  });
}

function workflowEvalComparisonChange(input: {
  readonly id: string;
  readonly metric: WorkflowEvalRunComparisonMetric;
  readonly label: string;
  readonly from?: JsonValue | undefined;
  readonly to?: JsonValue | undefined;
  readonly delta?: number | undefined;
  readonly direction: WorkflowEvalRunComparisonDirection;
  readonly severity: WorkflowEvalRunComparisonSeverity;
  readonly summary: string;
}): WorkflowEvalRunComparisonChange {
  return cleanObject({
    id: input.id,
    metric: input.metric,
    label: input.label,
    from: input.from,
    to: input.to,
    delta: input.delta,
    direction: input.direction,
    severity: input.severity,
    summary: input.summary
  }) as unknown as WorkflowEvalRunComparisonChange;
}

function addWorkflowEvalRunComparisonChange(
  changes: WorkflowEvalRunComparisonChange[],
  change: WorkflowEvalRunComparisonChange | undefined
): void {
  if (change !== undefined) {
    changes.push(change);
  }
}

function evalComparisonNumericDirection(
  from: number | undefined,
  to: number | undefined,
  polarity: "higher" | "lower" | "neutral"
): WorkflowEvalRunComparisonDirection {
  if (from === undefined || to === undefined || polarity === "neutral") {
    return "changed";
  }
  const delta = to - from;
  if (delta === 0) {
    return "unchanged";
  }
  if (polarity === "higher") {
    return delta > 0 ? "improved" : "regressed";
  }
  return delta < 0 ? "improved" : "regressed";
}

function evalComparisonMetricSummary(
  label: string,
  from: number | undefined,
  to: number | undefined,
  delta: number | undefined,
  direction: WorkflowEvalRunComparisonDirection
): string {
  const deltaLabel = delta === undefined ? "" : ` (${delta >= 0 ? "+" : ""}${delta})`;
  return `${label} ${direction} from ${comparisonValueLabel(from)} to ${comparisonValueLabel(to)}${deltaLabel}.`;
}

function comparisonValueLabel(value: JsonValue | undefined): string {
  if (value === undefined) {
    return "none";
  }
  if (typeof value === "string") {
    return value || "empty";
  }
  return String(value);
}

function workflowEvalComparisonChangeIsImprovement(change: WorkflowEvalRunComparisonChange): boolean {
  return change.direction === "improved";
}

function workflowEvalComparisonChangeIsRegression(change: WorkflowEvalRunComparisonChange): boolean {
  return change.direction === "regressed";
}

function workflowEvalRunComparisonSummary(
  candidateRecordId: string,
  baselineRecordId: string,
  status: WorkflowEvalRunComparisonDirection,
  improvements: number,
  regressions: number,
  criticalRegressions: number
): string {
  if (status === "unchanged") {
    return `Workflow eval run ${candidateRecordId} is unchanged from ${baselineRecordId}.`;
  }
  return `Workflow eval run ${candidateRecordId} ${status} against ${baselineRecordId}: ${improvements} improvement${improvements === 1 ? "" : "s"}, ${regressions} regression${regressions === 1 ? "" : "s"}, ${criticalRegressions} critical.`;
}

function roundEvalComparisonMetric(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function appProofBooleanComparisonChange(input: {
  readonly id: string;
  readonly metric: AppProofBundleComparisonMetric;
  readonly label: string;
  readonly from: boolean;
  readonly to: boolean;
  readonly preferred: boolean;
  readonly regressionSeverity: AppProofBundleComparisonSeverity;
}): AppProofBundleComparisonChange | undefined {
  if (input.from === input.to) {
    return undefined;
  }
  const direction: AppProofBundleComparisonDirection = input.to === input.preferred ? "improved" : "regressed";
  return appProofComparisonChange({
    id: input.id,
    metric: input.metric,
    label: input.label,
    from: input.from,
    to: input.to,
    direction,
    severity: direction === "regressed" ? input.regressionSeverity : "info",
    summary: `${input.label} changed from ${appProofValueLabel(input.from)} to ${appProofValueLabel(input.to)}.`
  });
}

function appProofNumericComparisonChange(input: {
  readonly id: string;
  readonly metric: AppProofBundleComparisonMetric;
  readonly label: string;
  readonly from: number | undefined;
  readonly to: number | undefined;
  readonly polarity: "higher" | "lower" | "neutral";
  readonly regressionSeverity?: AppProofBundleComparisonSeverity;
}): AppProofBundleComparisonChange | undefined {
  if (input.from === undefined && input.to === undefined) {
    return undefined;
  }
  if (input.from === input.to) {
    return undefined;
  }
  const delta = input.from !== undefined && input.to !== undefined ? roundAppProofMetric(input.to - input.from) : undefined;
  const direction = appProofNumericDirection(input.from, input.to, input.polarity);
  return appProofComparisonChange({
    id: input.id,
    metric: input.metric,
    label: input.label,
    from: input.from,
    to: input.to,
    delta,
    direction,
    severity: direction === "regressed" ? input.regressionSeverity ?? "warning" : "info",
    summary: appProofMetricSummary(input.label, input.from, input.to, delta, direction)
  });
}

function appProofIdentityComparisonChange(
  id: string,
  label: string,
  from: string | undefined,
  to: string | undefined,
  severity: AppProofBundleComparisonSeverity = "info"
): AppProofBundleComparisonChange | undefined {
  if (from === to) {
    return undefined;
  }
  return appProofComparisonChange({
    id,
    metric: id.startsWith("lineage.") ? "lineage" : "identity",
    label,
    from,
    to,
    direction: "changed",
    severity,
    summary: `${label} changed from ${appProofValueLabel(from)} to ${appProofValueLabel(to)}.`
  });
}

function appProofComparisonChange(input: {
  readonly id: string;
  readonly metric: AppProofBundleComparisonMetric;
  readonly label: string;
  readonly from?: JsonValue | undefined;
  readonly to?: JsonValue | undefined;
  readonly delta?: number | undefined;
  readonly direction: AppProofBundleComparisonDirection;
  readonly severity: AppProofBundleComparisonSeverity;
  readonly summary: string;
}): AppProofBundleComparisonChange {
  return cleanObject({
    id: input.id,
    metric: input.metric,
    label: input.label,
    from: input.from,
    to: input.to,
    delta: input.delta,
    direction: input.direction,
    severity: input.severity,
    summary: input.summary
  }) as unknown as AppProofBundleComparisonChange;
}

function addAppProofBundleComparisonChange(
  changes: AppProofBundleComparisonChange[],
  change: AppProofBundleComparisonChange | undefined
): void {
  if (change !== undefined) {
    changes.push(change);
  }
}

function appProofNumericDirection(
  from: number | undefined,
  to: number | undefined,
  polarity: "higher" | "lower" | "neutral"
): AppProofBundleComparisonDirection {
  if (from === undefined || to === undefined || polarity === "neutral") {
    return "changed";
  }
  const delta = to - from;
  if (delta === 0) {
    return "unchanged";
  }
  if (polarity === "higher") {
    return delta > 0 ? "improved" : "regressed";
  }
  return delta < 0 ? "improved" : "regressed";
}

function appProofMetricSummary(
  label: string,
  from: number | undefined,
  to: number | undefined,
  delta: number | undefined,
  direction: AppProofBundleComparisonDirection
): string {
  const deltaLabel = delta === undefined ? "" : ` (${delta >= 0 ? "+" : ""}${delta})`;
  return `${label} ${direction} from ${appProofValueLabel(from)} to ${appProofValueLabel(to)}${deltaLabel}.`;
}

function appProofValueLabel(value: JsonValue | undefined): string {
  if (value === undefined) {
    return "none";
  }
  if (typeof value === "string") {
    return value || "empty";
  }
  return String(value);
}

function appProofAverageScore(results: readonly { readonly score: number }[]): number | undefined {
  if (results.length === 0) {
    return undefined;
  }
  return roundAppProofMetric(results.reduce((sum, result) => sum + result.score, 0) / results.length);
}

function appProofRecordWorkflowEvalSuites(record: AppProofBundleRecord): number {
  return record.workflowEvalSuites ?? appProofSummaryNumber(record, "workflowEvalSuites") ?? record.evidence.workflowEvalResults.length;
}

function appProofSummaryNumber(record: AppProofBundleRecord, key: string): number | undefined {
  const summary = record.evidence.proof.summary as unknown as JsonObject;
  const value = summary[key];
  return typeof value === "number" ? value : undefined;
}

function appProofComparisonChangeIsImprovement(change: AppProofBundleComparisonChange): boolean {
  return change.direction === "improved";
}

function appProofComparisonChangeIsRegression(change: AppProofBundleComparisonChange): boolean {
  return change.direction === "regressed";
}

function appProofBundleComparisonSummary(
  candidateRecordId: string,
  baselineRecordId: string,
  status: AppProofBundleComparisonDirection,
  improvements: number,
  regressions: number,
  criticalRegressions: number
): string {
  if (status === "unchanged") {
    return `App proof bundle ${candidateRecordId} is unchanged from ${baselineRecordId}.`;
  }
  return `App proof bundle ${candidateRecordId} ${status} against ${baselineRecordId}: ${improvements} improvement${improvements === 1 ? "" : "s"}, ${regressions} regression${regressions === 1 ? "" : "s"}, ${criticalRegressions} critical.`;
}

function roundAppProofMetric(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function appProofBundleDriftAlerts(
  comparison: AppProofBundleComparison,
  options: AppProofBundleDriftHistoryOptions
): AppProofBundleDriftHistoryAlert[] {
  const maxCriticalRegressions = options.maxCriticalRegressions ?? 0;
  const minScoreRegression = options.minScoreRegression ?? 0.05;
  const alerts: AppProofBundleDriftHistoryAlert[] = [];
  const passRegression = comparison.changes.filter((change) => change.id === "status.passed" && appProofComparisonChangeIsRegression(change));
  if (passRegression.length > 0) {
    alerts.push(appProofBundleDriftAlert({
      kind: "pass_regression",
      severity: "critical",
      comparison,
      changes: passRegression,
      summary: `Proof pass status regressed for ${comparison.candidateRecordId} against ${comparison.baselineRecordId}.`,
      metadata: { candidateVersion: comparison.candidateVersion, baselineVersion: comparison.baselineVersion }
    }));
  }
  const stoppedEarly = comparison.changes.filter((change) => change.id === "status.stoppedEarly" && appProofComparisonChangeIsRegression(change));
  if (stoppedEarly.length > 0) {
    alerts.push(appProofBundleDriftAlert({
      kind: "stopped_early",
      severity: "warning",
      comparison,
      changes: stoppedEarly,
      summary: `Proof started stopping early for ${comparison.candidateRecordId}.`,
      metadata: { candidateVersion: comparison.candidateVersion, baselineVersion: comparison.baselineVersion }
    }));
  }
  if (comparison.criticalRegressions > maxCriticalRegressions) {
    const criticalChanges = comparison.changes.filter((change) => change.severity === "critical" && appProofComparisonChangeIsRegression(change));
    alerts.push(appProofBundleDriftAlert({
      kind: "critical_regression",
      severity: "critical",
      comparison,
      changes: criticalChanges,
      summary: `${comparison.criticalRegressions} critical proof regression${comparison.criticalRegressions === 1 ? "" : "s"} appeared for ${comparison.candidateRecordId}.`,
      metadata: { criticalRegressions: comparison.criticalRegressions, threshold: maxCriticalRegressions }
    }));
  }
  const coverageRegressions = comparison.changes.filter((change) => change.metric === "coverage" && appProofComparisonChangeIsRegression(change));
  if (coverageRegressions.length > 0) {
    alerts.push(appProofBundleDriftAlert({
      kind: "coverage_regression",
      severity: "warning",
      comparison,
      changes: coverageRegressions,
      summary: `${coverageRegressions.length} proof coverage regression${coverageRegressions.length === 1 ? "" : "s"} appeared for ${comparison.candidateRecordId}.`,
      metadata: { regressions: coverageRegressions.length }
    }));
  }
  const scoreRegressions = comparison.changes.filter((change) =>
    change.metric === "score" &&
    appProofComparisonChangeIsRegression(change) &&
    Math.abs(change.delta ?? 0) >= minScoreRegression
  );
  if (scoreRegressions.length > 0) {
    alerts.push(appProofBundleDriftAlert({
      kind: "score_regression",
      severity: "warning",
      comparison,
      changes: scoreRegressions,
      summary: `${scoreRegressions.length} proof score regression${scoreRegressions.length === 1 ? "" : "s"} crossed ${minScoreRegression}.`,
      metadata: { regressions: scoreRegressions.length, threshold: minScoreRegression }
    }));
  }
  return alerts;
}

function appProofBundleDriftAlert(input: {
  readonly kind: AppProofBundleDriftAlertKind;
  readonly severity: AppProofBundleComparisonSeverity;
  readonly comparison: AppProofBundleComparison;
  readonly changes: readonly AppProofBundleComparisonChange[];
  readonly summary: string;
  readonly metadata?: JsonObject | undefined;
}): AppProofBundleDriftHistoryAlert {
  const changeIds = input.changes.map((change) => change.id);
  const id = `appproof_alert_${stableFingerprint(cleanObject({
    kind: input.kind,
    severity: input.severity,
    baselineRecordId: input.comparison.baselineRecordId,
    candidateRecordId: input.comparison.candidateRecordId,
    changeIds,
    summary: input.summary
  })).slice(0, 16)}`;
  return cleanObject({
    id,
    kind: input.kind,
    severity: input.severity,
    bundleId: input.comparison.candidateBundleId,
    baselineRecordId: input.comparison.baselineRecordId,
    candidateRecordId: input.comparison.candidateRecordId,
    changeIds,
    summary: input.summary,
    metadata: input.metadata
  }) as unknown as AppProofBundleDriftHistoryAlert;
}

function appProofBundleDriftHistorySummary(
  entries: readonly AppProofBundleDriftHistoryEntry[],
  alerts: readonly AppProofBundleDriftHistoryAlert[]
): JsonObject {
  const compared = entries.filter((entry) => entry.comparison !== undefined);
  return cleanObject({
    records: entries.length,
    bundles: uniqueStrings(entries.map((entry) => entry.bundleId)).length,
    compared: compared.length,
    alerts: alerts.length,
    criticalAlerts: alerts.filter((alert) => alert.severity === "critical").length,
    warningAlerts: alerts.filter((alert) => alert.severity === "warning").length,
    passRegressions: alerts.filter((alert) => alert.kind === "pass_regression").length,
    coverageRegressions: alerts.filter((alert) => alert.kind === "coverage_regression").length,
    scoreRegressions: alerts.filter((alert) => alert.kind === "score_regression").length,
    stoppedEarlyAlerts: alerts.filter((alert) => alert.kind === "stopped_early").length,
    regressedComparisons: compared.filter((entry) => entry.comparison?.status === "regressed").length,
    improvedComparisons: compared.filter((entry) => entry.comparison?.status === "improved").length
  });
}

function normalizeAppProofDriftAlertSinks(
  options: AppProofBundleDriftAlertDeliveryPlanOptions
): AppProofBundleDriftAlertSink[] {
  const sinks = options.sinks !== undefined && options.sinks.length > 0
    ? options.sinks
    : [{ id: "console", kind: "console" }] satisfies readonly AppProofBundleDriftAlertSink[];
  return sinks.map((sink, index) => cleanObject({
    id: sink.id || `sink_${index + 1}`,
    kind: sink.kind,
    target: sink.target,
    minSeverity: sink.minSeverity ?? options.minSeverity ?? "warning",
    alertKinds: sink.alertKinds !== undefined ? [...sink.alertKinds] : undefined,
    bundleIds: sink.bundleIds !== undefined ? [...sink.bundleIds] : undefined,
    proofIds: sink.proofIds !== undefined ? [...sink.proofIds] : undefined,
    agentIds: sink.agentIds !== undefined ? [...sink.agentIds] : undefined,
    workflowIds: sink.workflowIds !== undefined ? [...sink.workflowIds] : undefined,
    releaseIds: sink.releaseIds !== undefined ? [...sink.releaseIds] : undefined,
    cadence: sink.cadence ?? options.cadence ?? "manual",
    metadata: sink.metadata
  }) as unknown as AppProofBundleDriftAlertSink);
}

function appProofDriftAlertSuppressionReason(
  alert: AppProofBundleDriftHistoryAlert,
  entry: AppProofBundleDriftHistoryEntry | undefined,
  sink: AppProofBundleDriftAlertSink,
  defaultMinSeverity: AppProofBundleComparisonSeverity
): AppProofBundleDriftAlertSuppressionReason | undefined {
  if (appProofAlertSeverityRank(alert.severity) < appProofAlertSeverityRank(sink.minSeverity ?? defaultMinSeverity)) {
    return "below_min_severity";
  }
  if (sink.alertKinds !== undefined && !sink.alertKinds.includes(alert.kind)) {
    return "kind_filtered";
  }
  if (sink.bundleIds !== undefined && !sink.bundleIds.includes(alert.bundleId)) {
    return "bundle_filtered";
  }
  if (sink.proofIds !== undefined && entry !== undefined && !sink.proofIds.includes(entry.proofId)) {
    return "proof_filtered";
  }
  if (sink.agentIds !== undefined && entry !== undefined && (entry.agentId === undefined || !sink.agentIds.includes(entry.agentId))) {
    return "agent_filtered";
  }
  if (sink.workflowIds !== undefined && entry !== undefined && (entry.workflowId === undefined || !sink.workflowIds.includes(entry.workflowId))) {
    return "workflow_filtered";
  }
  if (sink.releaseIds !== undefined && entry !== undefined && (entry.releaseId === undefined || !sink.releaseIds.includes(entry.releaseId))) {
    return "release_filtered";
  }
  return undefined;
}

function appProofDriftAlertDelivery(
  alert: AppProofBundleDriftHistoryAlert,
  sink: AppProofBundleDriftAlertSink,
  entry: AppProofBundleDriftHistoryEntry | undefined,
  cadence: AppProofBundleDriftAlertDeliveryCadence,
  createdAt: string
): AppProofBundleDriftAlertDelivery {
  const effectiveCadence = sink.cadence ?? cadence;
  const dedupeKey = stableFingerprint(cleanObject({
    sinkId: sink.id,
    alertId: alert.id,
    bundleId: alert.bundleId,
    baselineRecordId: alert.baselineRecordId,
    candidateRecordId: alert.candidateRecordId,
    alertKind: alert.kind
  }));
  const title = `${alert.severity.toUpperCase()} proof drift ${alert.kind} for ${alert.bundleId}`;
  const message = [
    alert.summary,
    `Bundle: ${alert.bundleId}`,
    `Candidate: ${alert.candidateRecordId}`,
    `Baseline: ${alert.baselineRecordId}`,
    entry !== undefined ? `Proof: ${entry.proofId} v${entry.version}` : undefined,
    entry?.agentId !== undefined ? `Agent: ${entry.agentId}` : undefined,
    entry?.workflowId !== undefined ? `Workflow: ${entry.workflowId}` : undefined,
    entry?.releaseId !== undefined ? `Release: ${entry.releaseId}` : undefined,
    alert.changeIds.length > 0 ? `Changes: ${alert.changeIds.join(", ")}` : undefined
  ].filter((line): line is string => line !== undefined).join("\n");
  return cleanObject({
    id: `appproof_delivery_${dedupeKey.slice(0, 16)}`,
    sinkId: sink.id,
    sinkKind: sink.kind,
    target: sink.target,
    alertId: alert.id,
    alertKind: alert.kind,
    severity: alert.severity,
    bundleId: alert.bundleId,
    proofId: entry?.proofId,
    baselineRecordId: alert.baselineRecordId,
    candidateRecordId: alert.candidateRecordId,
    agentId: entry?.agentId,
    workflowId: entry?.workflowId,
    releaseId: entry?.releaseId,
    title,
    message,
    dedupeKey,
    cadence: effectiveCadence,
    createdAt,
    metadata: cleanObject({
      driftHistoryAlert: cloneJson(alert),
      passed: entry?.passed,
      stoppedEarly: entry?.stoppedEarly,
      comparisonStatus: entry?.comparison?.status,
      criticalRegressions: entry?.comparison?.criticalRegressions
    })
  }) as unknown as AppProofBundleDriftAlertDelivery;
}

function appProofDriftAlertSuppression(
  alert: AppProofBundleDriftHistoryAlert,
  sink: AppProofBundleDriftAlertSink,
  reason: AppProofBundleDriftAlertSuppressionReason
): AppProofBundleDriftAlertSuppression {
  const fingerprint = stableFingerprint(cleanObject({
    sinkId: sink.id,
    alertId: alert.id,
    bundleId: alert.bundleId,
    candidateRecordId: alert.candidateRecordId,
    reason
  }));
  return {
    id: `appproof_suppression_${fingerprint.slice(0, 16)}`,
    sinkId: sink.id,
    alertId: alert.id,
    bundleId: alert.bundleId,
    candidateRecordId: alert.candidateRecordId,
    reason,
    summary: `Proof drift alert ${alert.id} suppressed for sink ${sink.id}: ${reason}.`
  };
}

function appProofDriftAlertDeliverySummary(
  history: AppProofBundleDriftHistory,
  sinks: readonly AppProofBundleDriftAlertSink[],
  deliveries: readonly AppProofBundleDriftAlertDelivery[],
  suppressions: readonly AppProofBundleDriftAlertSuppression[]
): JsonObject {
  return cleanObject({
    historyAlerts: history.alerts.length,
    sinks: sinks.length,
    deliveries: deliveries.length,
    suppressions: suppressions.length,
    criticalDeliveries: deliveries.filter((delivery) => delivery.severity === "critical").length,
    warningDeliveries: deliveries.filter((delivery) => delivery.severity === "warning").length,
    passRegressionDeliveries: deliveries.filter((delivery) => delivery.alertKind === "pass_regression").length,
    stoppedEarlyDeliveries: deliveries.filter((delivery) => delivery.alertKind === "stopped_early").length,
    criticalRegressionDeliveries: deliveries.filter((delivery) => delivery.alertKind === "critical_regression").length,
    coverageRegressionDeliveries: deliveries.filter((delivery) => delivery.alertKind === "coverage_regression").length,
    scoreRegressionDeliveries: deliveries.filter((delivery) => delivery.alertKind === "score_regression").length,
    sinkKinds: uniqueStrings(sinks.map((sink) => sink.kind))
  });
}

function appProofDriftAlertSinkFingerprintShape(sink: AppProofBundleDriftAlertSink): JsonObject {
  return cleanObject({
    id: sink.id,
    kind: sink.kind,
    target: sink.target,
    minSeverity: sink.minSeverity,
    alertKinds: sink.alertKinds !== undefined ? [...sink.alertKinds] : undefined,
    bundleIds: sink.bundleIds !== undefined ? [...sink.bundleIds] : undefined,
    proofIds: sink.proofIds !== undefined ? [...sink.proofIds] : undefined,
    agentIds: sink.agentIds !== undefined ? [...sink.agentIds] : undefined,
    workflowIds: sink.workflowIds !== undefined ? [...sink.workflowIds] : undefined,
    releaseIds: sink.releaseIds !== undefined ? [...sink.releaseIds] : undefined,
    cadence: sink.cadence
  });
}

function appProofAlertSeverityRank(severity: AppProofBundleComparisonSeverity): number {
  switch (severity) {
    case "info": return 0;
    case "warning": return 1;
    case "critical": return 2;
  }
}

function normalizeSuiteId(value: string, fallback: string): string {
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9_.:-]+/g, "-").replace(/^-+|-+$/g, "");
  return normalized || fallback.trim() || "eval-suite";
}

function cleanObject(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function stableFingerprint(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function jsonString(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function uniqueAgentRefs(agents: readonly AgentSpec[]): WorkflowEvalRunAgentRef[] {
  const refs = new Map<string, WorkflowEvalRunAgentRef>();
  for (const agent of agents) {
    refs.set(agent.id, cleanObject({
      id: agent.id,
      name: agent.name,
      model: agent.model,
      version: agent.version,
      fingerprint: agentEvalFingerprint(agent)
    }) as unknown as WorkflowEvalRunAgentRef);
  }
  return Array.from(refs.values()).sort((left, right) => left.id.localeCompare(right.id));
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

// Imports are hoisted; this one sits last so the lines above keep the numbers the docs cite.
import { ownField } from "./own-fields.js";
import { parseJsonOfFile } from "@omega/memory/json-fault";
