import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import type {
  AgentDeploymentTarget,
  AgentDeploymentTargetKind,
  AgentDeploymentTargetStatus,
  AgentReleaseEnvironment,
  AgentReleaseRecord,
  AgentReleaseScorecardAlertDeliveryCadence,
  AgentReleaseScorecardAlertSinkKind
} from "./releases.js";
import type { JsonObject, JsonValue } from "./types.js";

// This module stays public because release evidence and alert planning share these
// portable contracts and pure, dependency-injected analysis helpers.
export type AgentDeploymentHealthStatus = "ready" | "degraded" | "failed" | "planned";
export type AgentDeploymentAdapterReadinessStatus = AgentDeploymentHealthStatus;
export type AgentDeploymentAdapterCapability =
  | "health_check"
  | "release_invocation"
  | "workflow_invocation"
  | "streaming"
  | "logs"
  | "metrics"
  | "secrets"
  | "online_eval"
  | "drift_worker"
  | "rollback";
export type AgentDeploymentAdapterReadinessFindingKind =
  | "missing_adapter"
  | "missing_capability"
  | "missing_credential"
  | "missing_secret"
  | "missing_rollback"
  | "health_not_ready";
export type AgentDeploymentAdapterReadinessSeverity = "info" | "warning" | "critical";
export type AgentReleaseDeploymentDriftDirection = "unchanged" | "improved" | "regressed" | "missing_current" | "new_target";
export type AgentReleaseDeploymentDriftSeverity = "info" | "warning" | "critical";
export type AgentReleaseDeploymentDriftHistoryAlertKind =
  | "release_drift"
  | "target_regression"
  | "adapter_readiness_regression"
  | "missing_target"
  | "new_target";
export type AgentReleaseDeploymentDriftAlertSuppressionReason =
  | "below_min_severity"
  | "kind_filtered"
  | "agent_filtered"
  | "environment_filtered";

/** Options for `checkAgentDeploymentTarget`, which sends one GET to the target's `healthUrl` (or its `endpoint`). */
export interface AgentDeploymentHealthCheckOptions {
  /** Aborts the request after this many ms; the result is then `failed`. `0` or less sets no timeout. Default: 5000. */
  readonly timeoutMs?: number;
  /**
   * The status codes that count as healthy. The response must also be `ok` (200-299), so only 2xx
   * codes can pass and a list narrows which do. Default: any `ok` response. A miss gives `degraded`.
   */
  readonly expectedStatus?: number | readonly number[];
  /** Text the response body must contain, every string when several are given; a miss gives `degraded`. The body is read only when this is set. */
  readonly expectedBodyContains?: string | readonly string[];
  /** The check's timestamp (ISO-8601), recorded on the result and used in its id. Default: now. */
  readonly checkedAt?: string;
  /** The `fetch` used for the request. Default: the global `fetch`; without one the result is `failed`. */
  readonly fetch?: (input: string | URL, init?: RequestInit) => Promise<Response>;
}

export interface AgentDeploymentHealthCheckResult {
  readonly id: string;
  readonly targetId: string;
  readonly kind: AgentDeploymentTargetKind;
  readonly status: AgentDeploymentHealthStatus;
  readonly passed: boolean;
  readonly checkedAt: string;
  readonly durationMs: number;
  readonly endpoint?: string;
  readonly healthUrl?: string;
  readonly statusCode?: number;
  readonly ok?: boolean;
  readonly contentType?: string;
  readonly error?: string;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface AgentDeploymentAdapterReadinessFinding {
  readonly id: string;
  readonly kind: AgentDeploymentAdapterReadinessFindingKind;
  readonly severity: AgentDeploymentAdapterReadinessSeverity;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface AgentDeploymentAdapterReadiness {
  readonly id: string;
  readonly targetId: string;
  readonly adapter: string;
  readonly status: AgentDeploymentAdapterReadinessStatus;
  readonly ready: boolean;
  readonly checkedAt: string;
  readonly fingerprint: string;
  readonly requiredCapabilities: readonly AgentDeploymentAdapterCapability[];
  readonly observedCapabilities: readonly AgentDeploymentAdapterCapability[];
  readonly missingCapabilities: readonly AgentDeploymentAdapterCapability[];
  readonly requiredCredentialRefs: readonly string[];
  readonly resolvedCredentialRefs: readonly string[];
  readonly missingCredentialRefs: readonly string[];
  readonly requiredSecretRefs: readonly string[];
  readonly resolvedSecretRefs: readonly string[];
  readonly missingSecretRefs: readonly string[];
  readonly rollbackRef?: string;
  readonly healthCheckId?: string;
  readonly findings: readonly AgentDeploymentAdapterReadinessFinding[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface AgentDeploymentAdapterReadinessOptions {
  readonly adapter?: string;
  readonly checkedAt?: string;
  readonly requiredCapabilities?: readonly AgentDeploymentAdapterCapability[];
  readonly observedCapabilities?: readonly AgentDeploymentAdapterCapability[];
  readonly requiredCredentialRefs?: readonly string[];
  readonly resolvedCredentialRefs?: readonly string[];
  readonly requiredSecretRefs?: readonly string[];
  readonly resolvedSecretRefs?: readonly string[];
  readonly rollbackRef?: string;
  readonly health?: AgentDeploymentHealthCheckResult;
  readonly metadata?: JsonObject;
}

export interface AgentReleaseDeploymentDriftFinding {
  readonly id: string;
  readonly targetId: string;
  readonly direction: AgentReleaseDeploymentDriftDirection;
  readonly severity: AgentReleaseDeploymentDriftSeverity;
  readonly previousStatus?: AgentDeploymentHealthStatus | AgentDeploymentTargetStatus | undefined;
  readonly currentStatus?: AgentDeploymentHealthStatus | undefined;
  readonly evidenceId?: string | undefined;
  readonly healthCheckId?: string | undefined;
  readonly checkedAt?: string | undefined;
  readonly summary: string;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseDeploymentDriftReport {
  readonly id: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly environment: AgentReleaseEnvironment;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly ready: boolean;
  readonly targetCount: number;
  readonly checkedTargets: number;
  readonly readyTargets: number;
  readonly regressedTargets: number;
  readonly missingTargets: number;
  readonly findings: readonly AgentReleaseDeploymentDriftFinding[];
  readonly summary: string;
}

export interface AgentReleaseDeploymentDriftReportOptions {
  readonly generatedAt?: string;
}

export interface AgentReleaseDeploymentDriftReportFilter {
  readonly releaseId?: string;
  readonly agentId?: string;
  readonly environment?: AgentReleaseEnvironment;
  readonly limit?: number;
}

export interface AgentReleaseDeploymentDriftReportStore {
  saveReport(report: AgentReleaseDeploymentDriftReport): Promise<AgentReleaseDeploymentDriftReport>;
  getReport(id: string): Promise<AgentReleaseDeploymentDriftReport | undefined>;
  listReports(filter?: AgentReleaseDeploymentDriftReportFilter): Promise<AgentReleaseDeploymentDriftReport[]>;
}

export interface AgentReleaseDeploymentDriftHistoryAlert {
  readonly id: string;
  readonly kind: AgentReleaseDeploymentDriftHistoryAlertKind;
  readonly severity: AgentReleaseDeploymentDriftSeverity;
  readonly releaseId: string;
  readonly reportId: string;
  readonly targetId?: string | undefined;
  readonly findingIds: readonly string[];
  readonly generatedAt: string;
  readonly summary: string;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseDeploymentDriftHistoryEntry {
  readonly reportId: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly environment: AgentReleaseEnvironment;
  readonly generatedAt: string;
  readonly ready: boolean;
  readonly targetCount: number;
  readonly checkedTargets: number;
  readonly readyTargets: number;
  readonly regressedTargets: number;
  readonly missingTargets: number;
  readonly findings: number;
  readonly report: AgentReleaseDeploymentDriftReport;
  readonly alerts: readonly AgentReleaseDeploymentDriftHistoryAlert[];
}

export interface AgentReleaseDeploymentDriftHistory {
  readonly id: string;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly entries: readonly AgentReleaseDeploymentDriftHistoryEntry[];
  readonly alerts: readonly AgentReleaseDeploymentDriftHistoryAlert[];
  readonly summary: JsonObject;
}

export interface AgentReleaseDeploymentDriftHistoryOptions {
  readonly generatedAt?: string;
  readonly agentId?: string;
  readonly environment?: AgentReleaseEnvironment;
  readonly releaseId?: string;
  readonly limit?: number;
}

export interface AgentReleaseDeploymentDriftAlertSink {
  readonly id: string;
  readonly kind: AgentReleaseScorecardAlertSinkKind;
  readonly target?: string | undefined; readonly destination?: string | undefined;
  readonly minSeverity?: AgentReleaseDeploymentDriftSeverity | undefined;
  readonly alertKinds?: readonly AgentReleaseDeploymentDriftHistoryAlertKind[] | undefined;
  readonly agentIds?: readonly string[] | undefined;
  readonly environments?: readonly AgentReleaseEnvironment[] | undefined;
  readonly cadence?: AgentReleaseScorecardAlertDeliveryCadence | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseDeploymentDriftAlertDelivery {
  readonly id: string;
  readonly sinkId: string;
  readonly sinkKind: AgentReleaseScorecardAlertSinkKind;
  readonly target?: string | undefined; readonly destination?: string | undefined;
  readonly alertId: string;
  readonly alertKind: AgentReleaseDeploymentDriftHistoryAlertKind;
  readonly severity: AgentReleaseDeploymentDriftSeverity;
  readonly releaseId: string;
  readonly reportId: string;
  readonly targetId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly environment?: AgentReleaseEnvironment | undefined;
  readonly title: string;
  readonly message: string;
  readonly dedupeKey: string;
  readonly cadence: AgentReleaseScorecardAlertDeliveryCadence;
  readonly createdAt: string;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseDeploymentDriftAlertSuppression {
  readonly id: string;
  readonly sinkId: string;
  readonly alertId: string;
  readonly releaseId: string;
  readonly reportId: string;
  readonly reason: AgentReleaseDeploymentDriftAlertSuppressionReason;
  readonly summary: string;
}

export interface AgentReleaseDeploymentDriftAlertDeliveryPlan {
  readonly id: string;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly historyId: string;
  readonly cadence: AgentReleaseScorecardAlertDeliveryCadence;
  readonly sinks: readonly AgentReleaseDeploymentDriftAlertSink[];
  readonly deliveries: readonly AgentReleaseDeploymentDriftAlertDelivery[];
  readonly suppressions: readonly AgentReleaseDeploymentDriftAlertSuppression[];
  readonly summary: JsonObject;
}

export interface AgentReleaseDeploymentDriftAlertDeliveryPlanOptions {
  readonly generatedAt?: string;
  readonly cadence?: AgentReleaseScorecardAlertDeliveryCadence;
  readonly minSeverity?: AgentReleaseDeploymentDriftSeverity;
  readonly sinks?: readonly AgentReleaseDeploymentDriftAlertSink[];
  readonly maxDeliveries?: number;
}

export interface AgentReleaseDeploymentDriftSweepReleaseResult {
  readonly releaseId: string;
  readonly agentId: string;
  readonly environment: AgentReleaseEnvironment;
  readonly status: AgentReleaseRecord["status"];
  readonly targetCount: number;
  readonly checkedTargets: number;
  readonly readyTargets: number;
  readonly report?: AgentReleaseDeploymentDriftReport | undefined;
  readonly healthResults: readonly AgentDeploymentHealthCheckResult[];
  readonly skippedReason?: string | undefined;
  readonly error?: string | undefined;
}

export interface AgentReleaseDeploymentDriftSweep {
  readonly id: string;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly releases: readonly AgentReleaseDeploymentDriftSweepReleaseResult[];
  readonly reports: readonly AgentReleaseDeploymentDriftReport[];
  readonly history: AgentReleaseDeploymentDriftHistory;
  readonly deliveryPlan: AgentReleaseDeploymentDriftAlertDeliveryPlan;
  readonly summary: JsonObject;
}

export interface AgentReleaseDeploymentDriftSweepOptions extends AgentDeploymentHealthCheckOptions, AgentReleaseDeploymentDriftAlertDeliveryPlanOptions {
  readonly releaseIds?: readonly string[] | undefined;
  readonly agentId?: string | undefined;
  readonly environment?: AgentReleaseEnvironment | undefined;
  readonly statuses?: readonly AgentReleaseRecord["status"][] | undefined;
  readonly maxReleases?: number | undefined;
  readonly historyLimit?: number | undefined;
}

export class InMemoryAgentReleaseDeploymentDriftReportStore implements AgentReleaseDeploymentDriftReportStore {
  private readonly reports = new Map<string, AgentReleaseDeploymentDriftReport>();

  async saveReport(report: AgentReleaseDeploymentDriftReport): Promise<AgentReleaseDeploymentDriftReport> {
    this.reports.set(report.id, report);
    return report;
  }

  async getReport(id: string): Promise<AgentReleaseDeploymentDriftReport | undefined> {
    return this.reports.get(id);
  }

  async listReports(filter: AgentReleaseDeploymentDriftReportFilter = {}): Promise<AgentReleaseDeploymentDriftReport[]> {
    return filterDeploymentDriftReports(Array.from(this.reports.values()), filter);
  }
}

export async function checkAgentDeploymentTarget(
  target: AgentDeploymentTarget,
  options: AgentDeploymentHealthCheckOptions = {}
): Promise<AgentDeploymentHealthCheckResult> {
  const checkedAt = options.checkedAt ?? nowIso();
  const startedAt = Date.now();
  const endpoint = target.healthUrl ?? target.endpoint;
  const id = deploymentHealthCheckId(target, checkedAt);
  if (endpoint === undefined || !endpoint.trim()) {
    return deploymentHealthResult({
      id,
      target,
      checkedAt,
      durationMs: Date.now() - startedAt,
      status: "planned",
      summary: `Deployment target ${target.id} has no endpoint or healthUrl to check.`
    });
  }

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return deploymentHealthResult({
      id,
      target,
      checkedAt,
      durationMs: Date.now() - startedAt,
      status: "failed",
      endpoint,
      error: `Invalid deployment health URL: ${endpoint}`,
      summary: `Deployment target ${target.id} has an invalid health URL.`
    });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return deploymentHealthResult({
      id,
      target,
      checkedAt,
      durationMs: Date.now() - startedAt,
      status: "failed",
      endpoint,
      error: `Unsupported deployment health URL protocol: ${url.protocol}`,
      summary: `Deployment target ${target.id} uses unsupported health protocol ${url.protocol}.`
    });
  }

  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return deploymentHealthResult({
      id,
      target,
      checkedAt,
      durationMs: Date.now() - startedAt,
      status: "failed",
      endpoint,
      error: "No fetch implementation is available.",
      summary: `Deployment target ${target.id} cannot be checked because fetch is unavailable.`
    });
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 5_000;
  const timeout = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    const response = await fetchImpl(url, { method: "GET", signal: controller.signal });
    const contentType = response.headers.get("content-type") ?? undefined;
    const expectedStatusPassed = expectedStatusPasses(response.status, options.expectedStatus);
    const expectedBody = expectedBodyList(options.expectedBodyContains);
    const body = expectedBody.length > 0 ? await response.text() : "";
    const bodyPassed = expectedBody.length === 0 || expectedBody.every((needle) => body.includes(needle));
    const passed = response.ok && expectedStatusPassed && bodyPassed;
    const status: AgentDeploymentHealthStatus = passed ? "ready" : "degraded";
    return deploymentHealthResult({
      id,
      target,
      checkedAt,
      durationMs: Date.now() - startedAt,
      status,
      endpoint,
      statusCode: response.status,
      ok: response.ok,
      ...(contentType !== undefined ? { contentType } : {}),
      summary: passed
        ? `Deployment target ${target.id} is ready (${response.status}).`
        : `Deployment target ${target.id} responded but missed health expectations (${response.status}).`,
      metadata: cleanObject({
        expectedStatus: expectedStatusJson(options.expectedStatus),
        expectedBodyContains: expectedBody.length > 0 ? expectedBody : undefined,
        bodySnippet: body ? textStart(body, 500) : undefined
      })
    });
  } catch (error) {
    return deploymentHealthResult({
      id,
      target,
      checkedAt,
      durationMs: Date.now() - startedAt,
      status: "failed",
      endpoint,
      error: errorMessage(error),
      summary: `Deployment target ${target.id} health check failed.`
    });
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

export function deploymentTargetWithHealthCheck(
  target: AgentDeploymentTarget,
  health: AgentDeploymentHealthCheckResult
): AgentDeploymentTarget {
  return cleanObject({
    ...target,
    status: deploymentTargetStatusFromHealth(health),
    metadata: cleanObject({
      ...(target.metadata ?? {}),
      deploymentHealth: deploymentHealthCheckResultToJson(health)
    })
  }) as unknown as AgentDeploymentTarget;
}

export function deploymentHealthCheckResultToJson(result: AgentDeploymentHealthCheckResult): JsonObject {
  return cleanObject({
    id: result.id,
    targetId: result.targetId,
    kind: result.kind,
    status: result.status,
    passed: result.passed,
    checkedAt: result.checkedAt,
    durationMs: result.durationMs,
    endpoint: result.endpoint,
    healthUrl: result.healthUrl,
    statusCode: result.statusCode,
    ok: result.ok,
    contentType: result.contentType,
    error: result.error,
    summary: result.summary,
    metadata: result.metadata
  });
}

export function createAgentDeploymentAdapterReadiness(
  target: AgentDeploymentTarget,
  options: AgentDeploymentAdapterReadinessOptions = {}
): AgentDeploymentAdapterReadiness {
  const checkedAt = options.checkedAt ?? options.health?.checkedAt ?? nowIso();
  const adapter = options.adapter ?? target.adapter ?? "";
  const requiredCapabilities = uniqueDeploymentCapabilities(options.requiredCapabilities ?? []);
  const observedCapabilities = uniqueDeploymentCapabilities(options.observedCapabilities ?? []);
  const missingCapabilities = requiredCapabilities.filter((capability) => !observedCapabilities.includes(capability));
  const requiredCredentialRefs = uniqueStrings(options.requiredCredentialRefs ?? []);
  const resolvedCredentialRefs = uniqueStrings(options.resolvedCredentialRefs ?? []);
  const missingCredentialRefs = requiredCredentialRefs.filter((ref) => !resolvedCredentialRefs.includes(ref));
  const requiredSecretRefs = uniqueStrings(options.requiredSecretRefs ?? []);
  const resolvedSecretRefs = uniqueStrings(options.resolvedSecretRefs ?? []);
  const missingSecretRefs = requiredSecretRefs.filter((ref) => !resolvedSecretRefs.includes(ref));
  const findings: AgentDeploymentAdapterReadinessFinding[] = [];
  if (!adapter.trim()) {
    findings.push(deploymentAdapterReadinessFinding(target, "missing_adapter", "critical", "No deployment adapter is declared for this target."));
  }
  for (const capability of missingCapabilities) {
    findings.push(deploymentAdapterReadinessFinding(
      target,
      "missing_capability",
      "critical",
      `Deployment adapter ${adapter || target.id} is missing required capability ${capability}.`,
      { capability }
    ));
  }
  for (const ref of missingCredentialRefs) {
    findings.push(deploymentAdapterReadinessFinding(
      target,
      "missing_credential",
      "critical",
      `Deployment adapter ${adapter || target.id} is missing credential ref ${ref}.`,
      { credentialRef: ref }
    ));
  }
  for (const ref of missingSecretRefs) {
    findings.push(deploymentAdapterReadinessFinding(
      target,
      "missing_secret",
      "critical",
      `Deployment adapter ${adapter || target.id} is missing secret ref ${ref}.`,
      { secretRef: ref }
    ));
  }
  if (requiredCapabilities.includes("rollback") && !options.rollbackRef?.trim()) {
    findings.push(deploymentAdapterReadinessFinding(
      target,
      "missing_rollback",
      "critical",
      `Deployment adapter ${adapter || target.id} requires rollback proof before launch.`
    ));
  }
  if (options.health !== undefined && options.health.status !== "ready") {
    findings.push(deploymentAdapterReadinessFinding(
      target,
      "health_not_ready",
      options.health.status === "failed" ? "critical" : "warning",
      `Deployment target ${target.id} health is ${options.health.status}.`,
      { healthCheckId: options.health.id, healthStatus: options.health.status }
    ));
  }
  const status = deploymentAdapterReadinessStatus(findings);
  const ready = status === "ready";
  const summary = ready
    ? `Deployment adapter ${adapter || target.id} is ready for ${target.id}.`
    : `Deployment adapter ${adapter || target.id} has ${findings.length} readiness finding${findings.length === 1 ? "" : "s"} for ${target.id}.`;
  const fingerprintPayload = cleanObject({
    targetId: target.id,
    adapter: adapter || undefined,
    checkedAt,
    requiredCapabilities: requiredCapabilities.length ? [...requiredCapabilities] : undefined,
    observedCapabilities: observedCapabilities.length ? [...observedCapabilities] : undefined,
    missingCapabilities: missingCapabilities.length ? [...missingCapabilities] : undefined,
    requiredCredentialRefs: requiredCredentialRefs.length ? [...requiredCredentialRefs] : undefined,
    resolvedCredentialRefs: resolvedCredentialRefs.length ? [...resolvedCredentialRefs] : undefined,
    missingCredentialRefs: missingCredentialRefs.length ? [...missingCredentialRefs] : undefined,
    requiredSecretRefs: requiredSecretRefs.length ? [...requiredSecretRefs] : undefined,
    resolvedSecretRefs: resolvedSecretRefs.length ? [...resolvedSecretRefs] : undefined,
    missingSecretRefs: missingSecretRefs.length ? [...missingSecretRefs] : undefined,
    rollbackRef: options.rollbackRef,
    healthCheckId: options.health?.id,
    healthStatus: options.health?.status,
    findings: findings.map((finding) => cleanObject({
      kind: finding.kind,
      severity: finding.severity,
      summary: finding.summary
    }))
  });
  const fingerprint = stableFingerprint(fingerprintPayload);
  return cleanObject({
    id: `deployment_adapter_${slugId(target.id)}_${fingerprint.slice(0, 12)}`,
    targetId: target.id,
    adapter: adapter || target.id,
    status,
    ready,
    checkedAt,
    fingerprint,
    requiredCapabilities: [...requiredCapabilities],
    observedCapabilities: [...observedCapabilities],
    missingCapabilities: [...missingCapabilities],
    requiredCredentialRefs: [...requiredCredentialRefs],
    resolvedCredentialRefs: [...resolvedCredentialRefs],
    missingCredentialRefs: [...missingCredentialRefs],
    requiredSecretRefs: [...requiredSecretRefs],
    resolvedSecretRefs: [...resolvedSecretRefs],
    missingSecretRefs: [...missingSecretRefs],
    rollbackRef: options.rollbackRef,
    healthCheckId: options.health?.id,
    findings: findings.map(deploymentAdapterReadinessFindingToJson),
    summary,
    metadata: options.metadata
  }) as unknown as AgentDeploymentAdapterReadiness;
}

export function deploymentTargetWithAdapterReadiness(
  target: AgentDeploymentTarget,
  readiness: AgentDeploymentAdapterReadiness
): AgentDeploymentTarget {
  return cleanObject({
    ...target,
    status: deploymentTargetStatusFromAdapterReadiness(target.status, readiness),
    adapter: target.adapter ?? readiness.adapter,
    metadata: cleanObject({
      ...(target.metadata ?? {}),
      deploymentAdapterReadiness: deploymentAdapterReadinessToJson(readiness)
    })
  }) as unknown as AgentDeploymentTarget;
}

export function deploymentAdapterReadinessToJson(readiness: AgentDeploymentAdapterReadiness): JsonObject {
  return cleanObject({
    id: readiness.id,
    targetId: readiness.targetId,
    adapter: readiness.adapter,
    status: readiness.status,
    ready: readiness.ready,
    checkedAt: readiness.checkedAt,
    fingerprint: readiness.fingerprint,
    requiredCapabilities: [...readiness.requiredCapabilities],
    observedCapabilities: [...readiness.observedCapabilities],
    missingCapabilities: [...readiness.missingCapabilities],
    requiredCredentialRefs: [...readiness.requiredCredentialRefs],
    resolvedCredentialRefs: [...readiness.resolvedCredentialRefs],
    missingCredentialRefs: [...readiness.missingCredentialRefs],
    requiredSecretRefs: [...readiness.requiredSecretRefs],
    resolvedSecretRefs: [...readiness.resolvedSecretRefs],
    missingSecretRefs: [...readiness.missingSecretRefs],
    rollbackRef: readiness.rollbackRef,
    healthCheckId: readiness.healthCheckId,
    findings: readiness.findings.map(deploymentAdapterReadinessFindingToJson),
    summary: readiness.summary,
    metadata: readiness.metadata
  });
}

export function summarizeAgentDeploymentAdapterReadiness(readiness: AgentDeploymentAdapterReadiness): JsonObject {
  return cleanObject({
    id: readiness.id,
    targetId: readiness.targetId,
    adapter: readiness.adapter,
    status: readiness.status,
    ready: readiness.ready,
    checkedAt: readiness.checkedAt,
    requiredCapabilities: readiness.requiredCapabilities.length,
    observedCapabilities: readiness.observedCapabilities.length,
    missingCapabilities: readiness.missingCapabilities.length,
    missingCredentialRefs: readiness.missingCredentialRefs.length,
    missingSecretRefs: readiness.missingSecretRefs.length,
    rollbackReady: readiness.rollbackRef !== undefined,
    healthCheckId: readiness.healthCheckId,
    findings: readiness.findings.length,
    criticalFindings: readiness.findings.filter((finding) => finding.severity === "critical").length,
    warningFindings: readiness.findings.filter((finding) => finding.severity === "warning").length,
    summary: readiness.summary
  });
}

export function formatAgentDeploymentAdapterReadiness(readiness: AgentDeploymentAdapterReadiness): string {
  return [
    `Omega deployment adapter readiness: ${readiness.status}`,
    `Target: ${readiness.targetId}`,
    `Adapter: ${readiness.adapter}`,
    `Capabilities: ${readiness.observedCapabilities.length}/${readiness.requiredCapabilities.length} required observed`,
    `Credentials: ${readiness.resolvedCredentialRefs.length}/${readiness.requiredCredentialRefs.length} refs resolved`,
    `Secrets: ${readiness.resolvedSecretRefs.length}/${readiness.requiredSecretRefs.length} refs resolved`,
    `Rollback: ${readiness.rollbackRef ?? "none"}`,
    ...readiness.findings.map((finding) => `- ${finding.severity.toUpperCase()} ${finding.kind}: ${finding.summary}`)
  ].join("\n");
}

export function summarizeDeploymentHealthCheckResult(result: AgentDeploymentHealthCheckResult): JsonObject {
  return cleanObject({
    id: result.id,
    targetId: result.targetId,
    kind: result.kind,
    status: result.status,
    passed: result.passed,
    checkedAt: result.checkedAt,
    durationMs: result.durationMs,
    endpoint: result.endpoint,
    statusCode: result.statusCode,
    error: result.error,
    summary: result.summary
  });
}

export function deploymentHealthCheckResultWithAdapterReadiness(
  result: AgentDeploymentHealthCheckResult,
  readiness: AgentDeploymentAdapterReadiness
): AgentDeploymentHealthCheckResult {
  return cleanObject({
    ...result,
    metadata: cleanObject({
      ...(result.metadata ?? {}),
      deploymentAdapterReadiness: deploymentAdapterReadinessToJson(readiness)
    })
  }) as unknown as AgentDeploymentHealthCheckResult;
}

export function createAgentReleaseDeploymentDriftReport(
  release: AgentReleaseRecord,
  healthResults: readonly AgentDeploymentHealthCheckResult[],
  options: AgentReleaseDeploymentDriftReportOptions = {}
): AgentReleaseDeploymentDriftReport {
  const generatedAt = options.generatedAt ?? nowIso();
  const targetEvidence = release.evidence.filter((item) => item.kind === "deployment_target");
  const targetIds = targetEvidence.map((item) => deploymentTargetIdFromEvidence(item));
  const currentByTarget = new Map(healthResults.map((result) => [result.targetId, result]));
  const findings: AgentReleaseDeploymentDriftFinding[] = [];
  for (const evidence of targetEvidence) {
    const targetId = deploymentTargetIdFromEvidence(evidence);
    const previousStatus = deploymentStatusFromEvidence(evidence);
    const current = currentByTarget.get(targetId);
    findings.push(deploymentDriftFinding({
      releaseId: release.id,
      targetId,
      evidenceId: evidence.id,
      previousStatus,
      current
    }));
    const adapterDrift = deploymentAdapterReadinessDriftFinding({
      releaseId: release.id,
      targetId,
      evidenceId: evidence.id,
      previous: deploymentAdapterReadinessFromEvidence(evidence),
      current: current !== undefined ? deploymentAdapterReadinessFromHealth(current) : undefined,
      currentHealth: current
    });
    if (adapterDrift !== undefined) {
      findings.push(adapterDrift);
    }
  }
  for (const current of healthResults) {
    if (!targetIds.includes(current.targetId)) {
      findings.push(deploymentDriftFinding({
        releaseId: release.id,
        targetId: current.targetId,
        current
      }));
    }
  }

  const materialFindings = findings.filter((finding) => finding.direction !== "unchanged");
  const readyTargets = healthResults.filter((result) => result.status === "ready").length;
  const regressedTargets = findings.filter((finding) => finding.direction === "regressed").length;
  const missingTargets = findings.filter((finding) => finding.direction === "missing_current").length;
  const ready = materialFindings.every((finding) => finding.severity === "info");
  const summary = ready
    ? `Release ${release.id} deployment health is drift-free across ${targetEvidence.length} target${targetEvidence.length === 1 ? "" : "s"}.`
    : `Release ${release.id} has ${materialFindings.length} deployment drift finding${materialFindings.length === 1 ? "" : "s"} across ${targetEvidence.length} target${targetEvidence.length === 1 ? "" : "s"}.`;
  const fingerprint = stableFingerprint(cleanObject({
    releaseId: release.id,
    releaseFingerprint: release.fingerprint,
    generatedAt,
    healthResults: healthResults.map(deploymentHealthCheckResultToJson),
    findings: materialFindings.map((finding) => cleanObject({
      targetId: finding.targetId,
      direction: finding.direction,
      severity: finding.severity,
      previousStatus: finding.previousStatus,
      currentStatus: finding.currentStatus,
      metadata: finding.metadata
    }))
  }));
  return cleanObject({
    id: `deployment_drift_${slugId(release.id)}_${fingerprint.slice(0, 12)}`,
    releaseId: release.id,
    agentId: release.agentId,
    environment: release.environment,
    generatedAt,
    fingerprint,
    ready,
    targetCount: targetEvidence.length,
    checkedTargets: healthResults.filter((result) => targetIds.includes(result.targetId)).length,
    readyTargets,
    regressedTargets,
    missingTargets,
    findings: materialFindings.map(deploymentDriftFindingToJson),
    summary
  }) as unknown as AgentReleaseDeploymentDriftReport;
}

export function summarizeAgentReleaseDeploymentDriftReport(report: AgentReleaseDeploymentDriftReport): JsonObject {
  return cleanObject({
    id: report.id,
    releaseId: report.releaseId,
    agentId: report.agentId,
    environment: report.environment,
    generatedAt: report.generatedAt,
    fingerprint: report.fingerprint,
    ready: report.ready,
    targetCount: report.targetCount,
    checkedTargets: report.checkedTargets,
    readyTargets: report.readyTargets,
    regressedTargets: report.regressedTargets,
    missingTargets: report.missingTargets,
    findings: report.findings.length,
    criticalFindings: report.findings.filter((finding) => finding.severity === "critical").length,
    warningFindings: report.findings.filter((finding) => finding.severity === "warning").length,
    summary: report.summary
  });
}

export function formatAgentReleaseDeploymentDriftReport(report: AgentReleaseDeploymentDriftReport): string {
  return [
    `Omega release deployment drift: ${report.ready ? "ready" : `${report.findings.length} finding${report.findings.length === 1 ? "" : "s"}`}`,
    `Release: ${report.releaseId}`,
    `Environment: ${report.environment}`,
    `Targets: ${report.checkedTargets}/${report.targetCount} checked, ${report.readyTargets} ready, ${report.regressedTargets} regressed`,
    ...report.findings.map((finding) => `- ${finding.severity.toUpperCase()} ${finding.targetId}: ${finding.summary}`)
  ].join("\n");
}

export function createAgentReleaseDeploymentDriftHistory(
  reports: readonly AgentReleaseDeploymentDriftReport[],
  options: AgentReleaseDeploymentDriftHistoryOptions = {}
): AgentReleaseDeploymentDriftHistory {
  const generatedAt = options.generatedAt ?? nowIso();
  const filteredReports = reports
    .filter((report) =>
      (options.agentId === undefined || report.agentId === options.agentId) &&
      (options.environment === undefined || report.environment === options.environment) &&
      (options.releaseId === undefined || report.releaseId === options.releaseId)
    )
    .sort((left, right) => left.generatedAt.localeCompare(right.generatedAt) || left.id.localeCompare(right.id));
  const limit = options.limit !== undefined && options.limit > 0 ? Math.floor(options.limit) : undefined;
  const limitedReports = limit === undefined ? filteredReports : filteredReports.slice(Math.max(0, filteredReports.length - limit));
  const entries = limitedReports.map((report) => {
    const alerts = deploymentDriftHistoryAlerts(report);
    return {
      reportId: report.id,
      releaseId: report.releaseId,
      agentId: report.agentId,
      environment: report.environment,
      generatedAt: report.generatedAt,
      ready: report.ready,
      targetCount: report.targetCount,
      checkedTargets: report.checkedTargets,
      readyTargets: report.readyTargets,
      regressedTargets: report.regressedTargets,
      missingTargets: report.missingTargets,
      findings: report.findings.length,
      report,
      alerts
    } satisfies AgentReleaseDeploymentDriftHistoryEntry;
  });
  const alerts = entries.flatMap((entry) => [...entry.alerts]);
  const summary = deploymentDriftHistorySummary(entries, alerts);
  const fingerprint = stableFingerprint(cleanObject({
    generatedAt,
    filters: cleanObject({
      agentId: options.agentId,
      environment: options.environment,
      releaseId: options.releaseId,
      limit
    }),
    reports: limitedReports.map((report) => cleanObject({
      id: report.id,
      releaseId: report.releaseId,
      fingerprint: report.fingerprint,
      generatedAt: report.generatedAt
    })),
    alerts: alerts.map((alert) => cleanObject({
      kind: alert.kind,
      severity: alert.severity,
      releaseId: alert.releaseId,
      reportId: alert.reportId,
      targetId: alert.targetId,
      findingIds: [...alert.findingIds]
    }))
  }));
  return {
    id: `deployment_drift_history_${fingerprint.slice(0, 16)}`,
    generatedAt,
    fingerprint,
    entries,
    alerts,
    summary
  };
}

export function summarizeAgentReleaseDeploymentDriftHistory(history: AgentReleaseDeploymentDriftHistory): JsonObject {
  return cleanObject({
    id: history.id,
    generatedAt: history.generatedAt,
    fingerprint: history.fingerprint,
    entries: history.entries.length,
    alerts: history.alerts.length,
    summary: history.summary,
    latest: history.entries.slice(-1).map((entry) => cleanObject({
      reportId: entry.reportId,
      releaseId: entry.releaseId,
      agentId: entry.agentId,
      environment: entry.environment,
      generatedAt: entry.generatedAt,
      ready: entry.ready,
      findings: entry.findings,
      regressedTargets: entry.regressedTargets,
      missingTargets: entry.missingTargets
    }))[0],
    topAlerts: history.alerts.slice(0, 10).map((alert) => cleanObject({
      id: alert.id,
      kind: alert.kind,
      severity: alert.severity,
      releaseId: alert.releaseId,
      targetId: alert.targetId,
      summary: alert.summary
    }))
  });
}

export function formatAgentReleaseDeploymentDriftHistory(history: AgentReleaseDeploymentDriftHistory): string {
  const critical = history.alerts.filter((alert) => alert.severity === "critical").length;
  const warnings = history.alerts.filter((alert) => alert.severity === "warning").length;
  return [
    `Omega release deployment drift history: ${history.entries.length} reports, ${history.alerts.length} alerts`,
    `Critical: ${critical}, warnings: ${warnings}`,
    ...history.entries.slice(-10).map((entry) =>
      `- ${entry.releaseId} ${entry.environment} ${entry.generatedAt}: ${entry.ready ? "ready" : `${entry.findings} findings`} (${entry.checkedTargets}/${entry.targetCount} checked)`
    ),
    ...history.alerts.slice(0, 12).map((alert) =>
      `! ${alert.severity.toUpperCase()} ${alert.kind} ${alert.releaseId}${alert.targetId ? `/${alert.targetId}` : ""}: ${alert.summary}`
    )
  ].join("\n");
}

export function createAgentReleaseDeploymentDriftAlertDeliveryPlan(
  history: AgentReleaseDeploymentDriftHistory,
  options: AgentReleaseDeploymentDriftAlertDeliveryPlanOptions = {}
): AgentReleaseDeploymentDriftAlertDeliveryPlan {
  const generatedAt = options.generatedAt ?? nowIso();
  const cadence = options.cadence ?? "manual";
  const sinks = normalizeDeploymentDriftAlertSinks(options);
  const entriesByReport = new Map(history.entries.map((entry) => [entry.reportId, entry]));
  const deliveries: AgentReleaseDeploymentDriftAlertDelivery[] = [];
  const suppressions: AgentReleaseDeploymentDriftAlertSuppression[] = [];
  for (const alert of history.alerts) {
    const entry = entriesByReport.get(alert.reportId);
    for (const sink of sinks) {
      const suppressionReason = deploymentDriftAlertSuppressionReason(alert, entry, sink, options.minSeverity ?? "warning");
      if (suppressionReason !== undefined) {
        suppressions.push(deploymentDriftAlertSuppression(alert, sink, suppressionReason));
        continue;
      }
      deliveries.push(deploymentDriftAlertDelivery(alert, sink, entry, cadence, generatedAt));
    }
  }
  const limitedDeliveries = options.maxDeliveries !== undefined && options.maxDeliveries > 0
    ? deliveries.slice(0, options.maxDeliveries)
    : deliveries;
  const summary = deploymentDriftAlertDeliverySummary(history, sinks, limitedDeliveries, suppressions);
  const fingerprint = stableFingerprint(cleanObject({
    historyFingerprint: history.fingerprint,
    sinks: sinks.map(deploymentDriftAlertSinkFingerprintShape),
    cadence,
    deliveries: limitedDeliveries.map((delivery) => delivery.dedupeKey),
    suppressions: suppressions.map((suppression) => `${suppression.sinkId}:${suppression.alertId}:${suppression.reason}`),
    summary
  }));
  return cleanObject({
    id: `deployment_drift_alert_plan_${fingerprint.slice(0, 16)}`,
    generatedAt,
    fingerprint,
    historyId: history.id,
    cadence,
    sinks: toJsonValue(sinks),
    deliveries: toJsonValue(limitedDeliveries),
    suppressions: toJsonValue(suppressions),
    summary
  }) as unknown as AgentReleaseDeploymentDriftAlertDeliveryPlan;
}

export function summarizeAgentReleaseDeploymentDriftAlertDeliveryPlan(plan: AgentReleaseDeploymentDriftAlertDeliveryPlan): JsonObject {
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
      releaseId: delivery.releaseId,
      reportId: delivery.reportId,
      targetId: delivery.targetId,
      title: delivery.title
    }))
  });
}

export function formatAgentReleaseDeploymentDriftAlertDeliveryPlan(plan: AgentReleaseDeploymentDriftAlertDeliveryPlan): string {
  return [
    `Omega release deployment drift alert delivery plan: ${plan.deliveries.length} deliveries, ${plan.suppressions.length} suppressed`,
    `History: ${plan.historyId}`,
    `Cadence: ${plan.cadence}`,
    `Sinks: ${plan.sinks.map((sink) => `${sink.id}:${sink.kind}`).join(", ") || "none"}`,
    ...plan.deliveries.slice(0, 12).map((delivery) =>
      `- ${delivery.severity.toUpperCase()} ${delivery.sinkKind} ${delivery.releaseId}/${delivery.reportId}: ${delivery.title}`
    )
  ].join("\n");
}

export function agentReleaseDeploymentTargetsFromEvidence(release: AgentReleaseRecord): AgentDeploymentTarget[] {
  return release.evidence
    .filter((item) => item.kind === "deployment_target")
    .map((item, index) => {
      const metadata = item.metadata ?? {};
      const id = stringValue(metadata.id) ?? (item.id.replace(/^deployment_/, "") || `deployment-target-${index + 1}`);
      const kind = deploymentTargetKindFromUnknown(metadata.kind) ?? "local_server";
      const status = deploymentTargetStatusFromUnknown(metadata.status ?? item.status ?? (item.passed === false ? "failed" : "ready"));
      return cleanObject({
        id,
        name: stringValue(metadata.name),
        kind,
        status,
        environment: stringValue(metadata.environment) ?? release.environment,
        endpoint: stringValue(metadata.endpoint) ?? item.uri,
        healthUrl: stringValue(metadata.healthUrl),
        adapter: stringValue(metadata.adapter),
        version: stringValue(metadata.version),
        metadata
      }) as unknown as AgentDeploymentTarget;
    });
}

export async function runAgentReleaseDeploymentDriftSweep(
  releases: readonly AgentReleaseRecord[],
  options: AgentReleaseDeploymentDriftSweepOptions = {}
): Promise<AgentReleaseDeploymentDriftSweep> {
  const generatedAt = options.generatedAt ?? nowIso();
  const checkedAt = options.checkedAt ?? generatedAt;
  const selectedReleases = deploymentDriftSweepReleases(releases, options);
  const releaseResults: AgentReleaseDeploymentDriftSweepReleaseResult[] = [];
  const reports: AgentReleaseDeploymentDriftReport[] = [];
  for (const release of selectedReleases) {
    const targets = agentReleaseDeploymentTargetsFromEvidence(release);
    if (targets.length === 0) {
      releaseResults.push(cleanObject({
        releaseId: release.id,
        agentId: release.agentId,
        environment: release.environment,
        status: release.status,
        targetCount: 0,
        checkedTargets: 0,
        readyTargets: 0,
        healthResults: [],
        skippedReason: "no_deployment_targets"
      }) as unknown as AgentReleaseDeploymentDriftSweepReleaseResult);
      continue;
    }
    try {
      const healthOptions: AgentDeploymentHealthCheckOptions = {
        checkedAt,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.expectedStatus !== undefined ? { expectedStatus: options.expectedStatus } : {}),
        ...(options.expectedBodyContains !== undefined ? { expectedBodyContains: options.expectedBodyContains } : {}),
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {})
      };
      const healthResults = await Promise.all(targets.map(async (target) =>
        deploymentHealthCheckResultWithTargetAdapterReadiness(
          await checkAgentDeploymentTarget(target, healthOptions),
          target
        )
      ));
      const report = createAgentReleaseDeploymentDriftReport(release, healthResults, { generatedAt });
      reports.push(report);
      releaseResults.push(cleanObject({
        releaseId: release.id,
        agentId: release.agentId,
        environment: release.environment,
        status: release.status,
        targetCount: targets.length,
        checkedTargets: healthResults.length,
        readyTargets: healthResults.filter((health) => health.status === "ready").length,
        report: toJsonValue(report),
        healthResults: toJsonValue(healthResults)
      }) as unknown as AgentReleaseDeploymentDriftSweepReleaseResult);
    } catch (error) {
      releaseResults.push(cleanObject({
        releaseId: release.id,
        agentId: release.agentId,
        environment: release.environment,
        status: release.status,
        targetCount: targets.length,
        checkedTargets: 0,
        readyTargets: 0,
        healthResults: [],
        error: errorMessage(error)
      }) as unknown as AgentReleaseDeploymentDriftSweepReleaseResult);
    }
  }
  const history = createAgentReleaseDeploymentDriftHistory(reports, {
    generatedAt,
    ...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
    ...(options.environment !== undefined ? { environment: options.environment } : {}),
    ...(options.historyLimit !== undefined ? { limit: options.historyLimit } : {})
  });
  const deliveryPlan = createAgentReleaseDeploymentDriftAlertDeliveryPlan(history, {
    generatedAt,
    ...(options.cadence !== undefined ? { cadence: options.cadence } : {}),
    ...(options.minSeverity !== undefined ? { minSeverity: options.minSeverity } : {}),
    ...(options.sinks !== undefined ? { sinks: options.sinks } : {}),
    ...(options.maxDeliveries !== undefined ? { maxDeliveries: options.maxDeliveries } : {})
  });
  const summary = deploymentDriftSweepSummary(releaseResults, reports, history, deliveryPlan);
  const fingerprint = stableFingerprint(cleanObject({
    generatedAt,
    checkedAt,
    releases: releaseResults.map((result) => cleanObject({
      releaseId: result.releaseId,
      status: result.status,
      targetCount: result.targetCount,
      checkedTargets: result.checkedTargets,
      reportId: result.report?.id,
      skippedReason: result.skippedReason,
      error: result.error
    })),
    historyFingerprint: history.fingerprint,
    deliveryPlanFingerprint: deliveryPlan.fingerprint,
    summary
  }));
  return cleanObject({
    id: `deployment_drift_sweep_${fingerprint.slice(0, 16)}`,
    generatedAt,
    fingerprint,
    releases: toJsonValue(releaseResults),
    reports: toJsonValue(reports),
    history: toJsonValue(history),
    deliveryPlan: toJsonValue(storedAlertDeliveryPlan(deliveryPlan)),
    summary
  }) as unknown as AgentReleaseDeploymentDriftSweep;
}

export function summarizeAgentReleaseDeploymentDriftSweep(sweep: AgentReleaseDeploymentDriftSweep): JsonObject {
  return cleanObject({
    id: sweep.id,
    generatedAt: sweep.generatedAt,
    fingerprint: sweep.fingerprint,
    releases: sweep.releases.length,
    reports: sweep.reports.length,
    alerts: sweep.history.alerts.length,
    deliveries: sweep.deliveryPlan.deliveries.length,
    summary: sweep.summary,
    topReleases: sweep.releases.slice(0, 10).map((release) => cleanObject({
      releaseId: release.releaseId,
      agentId: release.agentId,
      environment: release.environment,
      status: release.status,
      targetCount: release.targetCount,
      checkedTargets: release.checkedTargets,
      readyTargets: release.readyTargets,
      reportId: release.report?.id,
      skippedReason: release.skippedReason,
      error: release.error
    }))
  });
}

export function formatAgentReleaseDeploymentDriftSweep(sweep: AgentReleaseDeploymentDriftSweep): string {
  const critical = sweep.history.alerts.filter((alert) => alert.severity === "critical").length;
  const warnings = sweep.history.alerts.filter((alert) => alert.severity === "warning").length;
  return [
    `Omega release deployment drift sweep: ${sweep.releases.length} releases, ${sweep.reports.length} reports`,
    `Alerts: ${sweep.history.alerts.length} (${critical} critical, ${warnings} warnings)`,
    `Deliveries: ${sweep.deliveryPlan.deliveries.length}`,
    ...sweep.releases.slice(0, 12).map((release) =>
      `- ${release.releaseId} ${release.environment}: ${release.skippedReason ?? release.error ?? `${release.checkedTargets}/${release.targetCount} checked`}`
    )
  ].join("\n");
}

function normalizeDeploymentDriftAlertSinks(
  options: AgentReleaseDeploymentDriftAlertDeliveryPlanOptions
): AgentReleaseDeploymentDriftAlertSink[] {
  const sinks = options.sinks !== undefined && options.sinks.length > 0
    ? options.sinks
    : [{ id: "console", kind: "console" }] satisfies readonly AgentReleaseDeploymentDriftAlertSink[];
  return sinks.map((sink, index) => cleanObject({
    id: sink.id || `sink_${index + 1}`,
    kind: sink.kind,
    target: sink.target,
    minSeverity: sink.minSeverity ?? options.minSeverity ?? "warning",
    alertKinds: sink.alertKinds !== undefined ? [...sink.alertKinds] : undefined,
    agentIds: sink.agentIds !== undefined ? [...sink.agentIds] : undefined,
    environments: sink.environments !== undefined ? [...sink.environments] : undefined,
    cadence: sink.cadence ?? options.cadence ?? "manual",
    metadata: sink.metadata
  }) as unknown as AgentReleaseDeploymentDriftAlertSink);
}

function deploymentDriftAlertSuppressionReason(
  alert: AgentReleaseDeploymentDriftHistoryAlert,
  entry: AgentReleaseDeploymentDriftHistoryEntry | undefined,
  sink: AgentReleaseDeploymentDriftAlertSink,
  defaultMinSeverity: AgentReleaseDeploymentDriftSeverity
): AgentReleaseDeploymentDriftAlertSuppressionReason | undefined {
  if (deploymentDriftSeverityRank(alert.severity) < deploymentDriftSeverityRank(sink.minSeverity ?? defaultMinSeverity)) {
    return "below_min_severity";
  }
  if (sink.alertKinds !== undefined && !sink.alertKinds.includes(alert.kind)) {
    return "kind_filtered";
  }
  if (sink.agentIds !== undefined && entry !== undefined && !sink.agentIds.includes(entry.agentId)) {
    return "agent_filtered";
  }
  if (sink.environments !== undefined && entry !== undefined && !sink.environments.includes(entry.environment)) {
    return "environment_filtered";
  }
  return undefined;
}

function deploymentDriftAlertDelivery(
  alert: AgentReleaseDeploymentDriftHistoryAlert,
  sink: AgentReleaseDeploymentDriftAlertSink,
  entry: AgentReleaseDeploymentDriftHistoryEntry | undefined,
  cadence: AgentReleaseScorecardAlertDeliveryCadence,
  createdAt: string
): AgentReleaseDeploymentDriftAlertDelivery {
  const effectiveCadence = sink.cadence ?? cadence;
  const dedupeKey = stableFingerprint(cleanObject({
    sinkId: sink.id,
    alertId: alert.id,
    releaseId: alert.releaseId,
    reportId: alert.reportId,
    alertKind: alert.kind,
    targetId: alert.targetId
  }));
  const title = `${alert.severity.toUpperCase()} deployment drift ${alert.kind} for ${alert.releaseId}`;
  const message = [
    alert.summary,
    `Release: ${alert.releaseId}`,
    `Report: ${alert.reportId}`,
    alert.targetId !== undefined ? `Target: ${alert.targetId}` : undefined,
    entry !== undefined ? `Scope: ${entry.agentId}/${entry.environment}` : undefined,
    alert.findingIds.length > 0 ? `Findings: ${alert.findingIds.join(", ")}` : undefined
  ].filter((line): line is string => line !== undefined).join("\n");
  return cleanObject({
    id: `deployment_drift_delivery_${dedupeKey.slice(0, 16)}`,
    sinkId: sink.id,
    sinkKind: sink.kind,
    target: sink.target,
    alertId: alert.id,
    alertKind: alert.kind,
    severity: alert.severity,
    releaseId: alert.releaseId,
    reportId: alert.reportId,
    targetId: alert.targetId,
    agentId: entry?.agentId,
    environment: entry?.environment,
    title,
    message,
    dedupeKey,
    cadence: effectiveCadence,
    createdAt,
    metadata: cleanObject({
      driftHistoryAlert: toJsonValue(alert),
      reportFingerprint: entry?.report.fingerprint,
      targetCount: entry?.targetCount,
      checkedTargets: entry?.checkedTargets,
      readyTargets: entry?.readyTargets,
      regressedTargets: entry?.regressedTargets,
      missingTargets: entry?.missingTargets,
      adapterReadinessDrift: alert.metadata?.adapterReadinessDrift === true ? true : undefined,
      adapter: stringValue(alert.metadata?.adapter),
      currentMissingCapabilities: jsonStringArray(alert.metadata?.currentMissingCapabilities),
      currentMissingCredentialRefs: jsonStringArray(alert.metadata?.currentMissingCredentialRefs),
      currentMissingSecretRefs: jsonStringArray(alert.metadata?.currentMissingSecretRefs)
    })
  }) as unknown as AgentReleaseDeploymentDriftAlertDelivery;
}

function deploymentDriftAlertSuppression(
  alert: AgentReleaseDeploymentDriftHistoryAlert,
  sink: AgentReleaseDeploymentDriftAlertSink,
  reason: AgentReleaseDeploymentDriftAlertSuppressionReason
): AgentReleaseDeploymentDriftAlertSuppression {
  const fingerprint = stableFingerprint(cleanObject({
    sinkId: sink.id,
    alertId: alert.id,
    releaseId: alert.releaseId,
    reportId: alert.reportId,
    reason
  }));
  return {
    id: `deployment_drift_suppression_${fingerprint.slice(0, 16)}`,
    sinkId: sink.id,
    alertId: alert.id,
    releaseId: alert.releaseId,
    reportId: alert.reportId,
    reason,
    summary: `Deployment drift alert ${alert.id} suppressed for sink ${sink.id}: ${reason}.`
  };
}

function deploymentDriftAlertDeliverySummary(
  history: AgentReleaseDeploymentDriftHistory,
  sinks: readonly AgentReleaseDeploymentDriftAlertSink[],
  deliveries: readonly AgentReleaseDeploymentDriftAlertDelivery[],
  suppressions: readonly AgentReleaseDeploymentDriftAlertSuppression[]
): JsonObject {
  return cleanObject({
    historyAlerts: history.alerts.length,
    sinks: sinks.length,
    deliveries: deliveries.length,
    suppressions: suppressions.length,
    criticalDeliveries: deliveries.filter((delivery) => delivery.severity === "critical").length,
    warningDeliveries: deliveries.filter((delivery) => delivery.severity === "warning").length,
    releaseDriftDeliveries: deliveries.filter((delivery) => delivery.alertKind === "release_drift").length,
    targetRegressionDeliveries: deliveries.filter((delivery) => delivery.alertKind === "target_regression").length,
    adapterReadinessRegressionDeliveries: deliveries.filter((delivery) => delivery.alertKind === "adapter_readiness_regression").length,
    missingTargetDeliveries: deliveries.filter((delivery) => delivery.alertKind === "missing_target").length,
    newTargetDeliveries: deliveries.filter((delivery) => delivery.alertKind === "new_target").length,
    sinkKinds: uniqueStrings(sinks.map((sink) => sink.kind))
  });
}

function deploymentDriftAlertSinkFingerprintShape(sink: AgentReleaseDeploymentDriftAlertSink): JsonObject {
  return cleanObject({
    id: sink.id,
    kind: sink.kind,
    target: sink.target,
    minSeverity: sink.minSeverity,
    alertKinds: sink.alertKinds !== undefined ? [...sink.alertKinds] : undefined,
    agentIds: sink.agentIds !== undefined ? [...sink.agentIds] : undefined,
    environments: sink.environments !== undefined ? [...sink.environments] : undefined,
    cadence: sink.cadence
  });
}

function deploymentDriftSweepReleases(
  releases: readonly AgentReleaseRecord[],
  options: AgentReleaseDeploymentDriftSweepOptions
): AgentReleaseRecord[] {
  const statuses = options.statuses ?? ["ready", "promoted"] satisfies readonly AgentReleaseRecord["status"][];
  const releaseIds = new Set(options.releaseIds ?? []);
  const filtered = releases.filter((release) =>
    (releaseIds.size === 0 || releaseIds.has(release.id)) &&
    (options.agentId === undefined || release.agentId === options.agentId) &&
    (options.environment === undefined || release.environment === options.environment) &&
    statuses.includes(release.status)
  ).sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
  return options.maxReleases !== undefined && options.maxReleases > 0
    ? filtered.slice(-Math.floor(options.maxReleases))
    : filtered;
}

function deploymentDriftSweepSummary(
  releases: readonly AgentReleaseDeploymentDriftSweepReleaseResult[],
  reports: readonly AgentReleaseDeploymentDriftReport[],
  history: AgentReleaseDeploymentDriftHistory,
  deliveryPlan: AgentReleaseDeploymentDriftAlertDeliveryPlan
): JsonObject {
  return cleanObject({
    releases: releases.length,
    checkedReleases: releases.filter((release) => release.report !== undefined).length,
    skippedReleases: releases.filter((release) => release.skippedReason !== undefined).length,
    failedReleases: releases.filter((release) => release.error !== undefined).length,
    reports: reports.length,
    readyReports: reports.filter((report) => report.ready).length,
    driftReports: reports.filter((report) => !report.ready).length,
    targets: releases.reduce((total, release) => total + release.targetCount, 0),
    checkedTargets: releases.reduce((total, release) => total + release.checkedTargets, 0),
    readyTargets: releases.reduce((total, release) => total + release.readyTargets, 0),
    alerts: history.alerts.length,
    criticalAlerts: history.alerts.filter((alert) => alert.severity === "critical").length,
    warningAlerts: history.alerts.filter((alert) => alert.severity === "warning").length,
    deliveries: deliveryPlan.deliveries.length,
    criticalDeliveries: deliveryPlan.deliveries.filter((delivery) => delivery.severity === "critical").length,
    warningDeliveries: deliveryPlan.deliveries.filter((delivery) => delivery.severity === "warning").length
  });
}

function deploymentHealthResult(input: {
  readonly id: string;
  readonly target: AgentDeploymentTarget;
  readonly checkedAt: string;
  readonly durationMs: number;
  readonly status: AgentDeploymentHealthStatus;
  readonly endpoint?: string;
  readonly statusCode?: number;
  readonly ok?: boolean;
  readonly contentType?: string;
  readonly error?: string;
  readonly summary: string;
  readonly metadata?: JsonObject;
}): AgentDeploymentHealthCheckResult {
  return cleanObject({
    id: input.id,
    targetId: input.target.id,
    kind: input.target.kind,
    status: input.status,
    passed: input.status === "ready",
    checkedAt: input.checkedAt,
    durationMs: input.durationMs,
    endpoint: input.endpoint ?? input.target.endpoint,
    healthUrl: input.target.healthUrl,
    statusCode: input.statusCode,
    ok: input.ok,
    contentType: input.contentType,
    error: input.error,
    summary: input.summary,
    metadata: input.metadata
  }) as unknown as AgentDeploymentHealthCheckResult;
}

function deploymentDriftFinding(input: {
  readonly releaseId: string;
  readonly targetId: string;
  readonly evidenceId?: string | undefined;
  readonly previousStatus?: AgentDeploymentHealthStatus | AgentDeploymentTargetStatus | undefined;
  readonly current?: AgentDeploymentHealthCheckResult | undefined;
}): AgentReleaseDeploymentDriftFinding {
  const previousStatus = input.previousStatus;
  const current = input.current;
  if (previousStatus === undefined) {
    return cleanObject({
      id: `deployment_drift_${slugId(input.releaseId)}_${slugId(input.targetId)}`,
      targetId: input.targetId,
      direction: "new_target",
      severity: "info",
      currentStatus: current?.status,
      healthCheckId: current?.id,
      checkedAt: current?.checkedAt,
      summary: `Deployment target ${input.targetId} is not pinned to the release evidence.`
    }) as unknown as AgentReleaseDeploymentDriftFinding;
  }
  if (current === undefined) {
    return cleanObject({
      id: `deployment_drift_${slugId(input.releaseId)}_${slugId(input.targetId)}`,
      targetId: input.targetId,
      direction: "missing_current",
      severity: previousStatus === "ready" ? "warning" : "info",
      previousStatus,
      evidenceId: input.evidenceId,
      summary: `Deployment target ${input.targetId} has no current health check result.`
    }) as unknown as AgentReleaseDeploymentDriftFinding;
  }
  const delta = deploymentHealthRank(current.status) - deploymentHealthRank(previousStatus);
  const direction: AgentReleaseDeploymentDriftDirection = delta < 0 ? "regressed" : delta > 0 ? "improved" : "unchanged";
  const severity: AgentReleaseDeploymentDriftSeverity =
    direction !== "regressed"
      ? "info"
      : current.status === "failed" ? "critical" : "warning";
  return cleanObject({
    id: `deployment_drift_${slugId(input.releaseId)}_${slugId(input.targetId)}`,
    targetId: input.targetId,
    direction,
    severity,
    previousStatus,
    currentStatus: current.status,
    evidenceId: input.evidenceId,
    healthCheckId: current.id,
    checkedAt: current.checkedAt,
    summary: deploymentDriftSummary(input.targetId, previousStatus, current.status, direction),
    metadata: cleanObject({
      statusCode: current.statusCode,
      error: current.error
    })
  }) as unknown as AgentReleaseDeploymentDriftFinding;
}

function deploymentDriftFindingToJson(finding: AgentReleaseDeploymentDriftFinding): JsonObject {
  return cleanObject({
    id: finding.id,
    targetId: finding.targetId,
    direction: finding.direction,
    severity: finding.severity,
    previousStatus: finding.previousStatus,
    currentStatus: finding.currentStatus,
    evidenceId: finding.evidenceId,
    healthCheckId: finding.healthCheckId,
    checkedAt: finding.checkedAt,
    summary: finding.summary,
    metadata: finding.metadata
  });
}

function deploymentDriftSummary(
  targetId: string,
  previousStatus: AgentDeploymentHealthStatus | AgentDeploymentTargetStatus,
  currentStatus: AgentDeploymentHealthStatus,
  direction: AgentReleaseDeploymentDriftDirection
): string {
  if (direction === "unchanged") {
    return `Deployment target ${targetId} remains ${currentStatus}.`;
  }
  if (direction === "improved") {
    return `Deployment target ${targetId} improved from ${previousStatus} to ${currentStatus}.`;
  }
  return `Deployment target ${targetId} regressed from ${previousStatus} to ${currentStatus}.`;
}

function deploymentAdapterReadinessDriftFinding(input: {
  readonly releaseId: string;
  readonly targetId: string;
  readonly evidenceId: string;
  readonly previous?: JsonObject | undefined;
  readonly current?: JsonObject | undefined;
  readonly currentHealth?: AgentDeploymentHealthCheckResult | undefined;
}): AgentReleaseDeploymentDriftFinding | undefined {
  const previousStatus = deploymentAdapterReadinessStatusFromMetadata(input.previous);
  const currentStatus = deploymentAdapterReadinessStatusFromMetadata(input.current);
  if (previousStatus === undefined && currentStatus === undefined) {
    return undefined;
  }
  if (previousStatus !== undefined && currentStatus === undefined && input.currentHealth !== undefined) {
    return cleanObject({
      id: `deployment_adapter_drift_${slugId(input.releaseId)}_${slugId(input.targetId)}`,
      targetId: input.targetId,
      direction: "missing_current",
      severity: previousStatus === "ready" ? "warning" : "info",
      previousStatus,
      evidenceId: input.evidenceId,
      healthCheckId: input.currentHealth.id,
      checkedAt: input.currentHealth.checkedAt,
      summary: `Deployment target ${input.targetId} has current health evidence but no current adapter readiness evidence.`,
      metadata: deploymentAdapterDriftMetadata(input.previous, input.current)
    }) as unknown as AgentReleaseDeploymentDriftFinding;
  }
  if (previousStatus === undefined || currentStatus === undefined || previousStatus === currentStatus) {
    return undefined;
  }
  const delta = deploymentHealthRank(currentStatus) - deploymentHealthRank(previousStatus);
  const direction: AgentReleaseDeploymentDriftDirection = delta < 0 ? "regressed" : delta > 0 ? "improved" : "unchanged";
  if (direction === "unchanged") {
    return undefined;
  }
  return cleanObject({
    id: `deployment_adapter_drift_${slugId(input.releaseId)}_${slugId(input.targetId)}`,
    targetId: input.targetId,
    direction,
    severity: direction === "regressed"
      ? currentStatus === "failed" ? "critical" : "warning"
      : "info",
    previousStatus,
    currentStatus,
    evidenceId: input.evidenceId,
    healthCheckId: input.currentHealth?.id,
    checkedAt: input.currentHealth?.checkedAt,
    summary: `Deployment adapter readiness for ${input.targetId} ${direction} from ${previousStatus} to ${currentStatus}.`,
    metadata: deploymentAdapterDriftMetadata(input.previous, input.current)
  }) as unknown as AgentReleaseDeploymentDriftFinding;
}

function deploymentAdapterDriftMetadata(
  previous: JsonObject | undefined,
  current: JsonObject | undefined
): JsonObject {
  return cleanObject({
    adapterReadinessDrift: true,
    adapter: stringValue(current?.adapter) ?? stringValue(previous?.adapter),
    previousReady: typeof previous?.ready === "boolean" ? previous.ready : undefined,
    currentReady: typeof current?.ready === "boolean" ? current.ready : undefined,
    previousFingerprint: stringValue(previous?.fingerprint),
    currentFingerprint: stringValue(current?.fingerprint),
    previousMissingCapabilities: jsonStringArray(previous?.missingCapabilities),
    currentMissingCapabilities: jsonStringArray(current?.missingCapabilities),
    previousMissingCredentialRefs: jsonStringArray(previous?.missingCredentialRefs),
    currentMissingCredentialRefs: jsonStringArray(current?.missingCredentialRefs),
    previousMissingSecretRefs: jsonStringArray(previous?.missingSecretRefs),
    currentMissingSecretRefs: jsonStringArray(current?.missingSecretRefs)
  });
}

function deploymentAdapterReadinessFromEvidence(evidence: { readonly metadata?: JsonObject | undefined }): JsonObject | undefined {
  const readiness = evidence.metadata?.deploymentAdapterReadiness;
  return isJsonObject(readiness) ? readiness : undefined;
}

function deploymentAdapterReadinessFromHealth(result: AgentDeploymentHealthCheckResult): JsonObject | undefined {
  const readiness = result.metadata?.deploymentAdapterReadiness;
  return isJsonObject(readiness) ? readiness : undefined;
}

function deploymentHealthCheckResultWithTargetAdapterReadiness(
  result: AgentDeploymentHealthCheckResult,
  target: AgentDeploymentTarget
): AgentDeploymentHealthCheckResult {
  const readiness = target.metadata?.deploymentAdapterReadiness;
  if (!isJsonObject(readiness)) {
    return result;
  }
  return cleanObject({
    ...result,
    metadata: cleanObject({
      ...(result.metadata ?? {}),
      deploymentAdapterReadiness: readiness
    })
  }) as unknown as AgentDeploymentHealthCheckResult;
}

function deploymentAdapterReadinessStatusFromMetadata(readiness: JsonObject | undefined): AgentDeploymentAdapterReadinessStatus | undefined {
  if (readiness === undefined) {
    return undefined;
  }
  if (isDeploymentHealthStatus(readiness.status)) {
    return readiness.status;
  }
  if (readiness.ready === true) {
    return "ready";
  }
  if (readiness.ready === false) {
    return "failed";
  }
  return undefined;
}

function deploymentDriftHistoryAlerts(report: AgentReleaseDeploymentDriftReport): AgentReleaseDeploymentDriftHistoryAlert[] {
  const alerts: AgentReleaseDeploymentDriftHistoryAlert[] = [];
  const blockingFindings = report.findings.filter((finding) => finding.severity === "critical" || finding.severity === "warning");
  if (blockingFindings.length > 0) {
    const severity = blockingFindings.some((finding) => finding.severity === "critical") ? "critical" : "warning";
    alerts.push(deploymentDriftHistoryAlert({
      kind: "release_drift",
      severity,
      report,
      findings: blockingFindings,
      summary: `Release ${report.releaseId} has ${blockingFindings.length} warning or critical deployment drift finding${blockingFindings.length === 1 ? "" : "s"}.`
    }));
  }
  for (const finding of report.findings) {
    const adapterReadinessDrift = isAdapterReadinessDriftFinding(finding);
    if (finding.direction === "regressed") {
      alerts.push(deploymentDriftHistoryAlert({
        kind: adapterReadinessDrift ? "adapter_readiness_regression" : "target_regression",
        severity: finding.severity,
        report,
        targetId: finding.targetId,
        findings: [finding],
        summary: finding.summary
      }));
    } else if (finding.direction === "missing_current") {
      alerts.push(deploymentDriftHistoryAlert({
        kind: adapterReadinessDrift ? "adapter_readiness_regression" : "missing_target",
        severity: finding.severity,
        report,
        targetId: finding.targetId,
        findings: [finding],
        summary: finding.summary
      }));
    } else if (finding.direction === "new_target") {
      alerts.push(deploymentDriftHistoryAlert({
        kind: "new_target",
        severity: "info",
        report,
        targetId: finding.targetId,
        findings: [finding],
        summary: finding.summary
      }));
    }
  }
  return alerts.sort((left, right) => deploymentDriftSeverityRank(right.severity) - deploymentDriftSeverityRank(left.severity) || left.id.localeCompare(right.id));
}

function isAdapterReadinessDriftFinding(finding: AgentReleaseDeploymentDriftFinding): boolean {
  return finding.metadata?.adapterReadinessDrift === true;
}

function deploymentDriftHistoryAlert(input: {
  readonly kind: AgentReleaseDeploymentDriftHistoryAlertKind;
  readonly severity: AgentReleaseDeploymentDriftSeverity;
  readonly report: AgentReleaseDeploymentDriftReport;
  readonly targetId?: string | undefined;
  readonly findings: readonly AgentReleaseDeploymentDriftFinding[];
  readonly summary: string;
}): AgentReleaseDeploymentDriftHistoryAlert {
  const id = `deployment_drift_alert_${stableFingerprint(cleanObject({
    kind: input.kind,
    severity: input.severity,
    reportId: input.report.id,
    releaseId: input.report.releaseId,
    targetId: input.targetId,
    findingIds: input.findings.map((finding) => finding.id),
    summary: input.summary
  })).slice(0, 16)}`;
  const adapterFindingMetadata = input.findings.find(isAdapterReadinessDriftFinding)?.metadata;
  return cleanObject({
    id,
    kind: input.kind,
    severity: input.severity,
    releaseId: input.report.releaseId,
    reportId: input.report.id,
    targetId: input.targetId,
    findingIds: input.findings.map((finding) => finding.id),
    generatedAt: input.report.generatedAt,
    summary: input.summary,
    metadata: cleanObject({
      agentId: input.report.agentId,
      environment: input.report.environment,
      targetCount: input.report.targetCount,
      checkedTargets: input.report.checkedTargets,
      readyTargets: input.report.readyTargets,
      regressedTargets: input.report.regressedTargets,
      missingTargets: input.report.missingTargets,
      adapterReadinessDrift: adapterFindingMetadata !== undefined ? true : undefined,
      adapter: stringValue(adapterFindingMetadata?.adapter),
      previousReady: jsonBoolean(adapterFindingMetadata?.previousReady),
      currentReady: jsonBoolean(adapterFindingMetadata?.currentReady),
      previousMissingCapabilities: jsonStringArray(adapterFindingMetadata?.previousMissingCapabilities),
      currentMissingCapabilities: jsonStringArray(adapterFindingMetadata?.currentMissingCapabilities),
      previousMissingCredentialRefs: jsonStringArray(adapterFindingMetadata?.previousMissingCredentialRefs),
      currentMissingCredentialRefs: jsonStringArray(adapterFindingMetadata?.currentMissingCredentialRefs),
      previousMissingSecretRefs: jsonStringArray(adapterFindingMetadata?.previousMissingSecretRefs),
      currentMissingSecretRefs: jsonStringArray(adapterFindingMetadata?.currentMissingSecretRefs)
    })
  }) as unknown as AgentReleaseDeploymentDriftHistoryAlert;
}

function deploymentDriftHistorySummary(
  entries: readonly AgentReleaseDeploymentDriftHistoryEntry[],
  alerts: readonly AgentReleaseDeploymentDriftHistoryAlert[]
): JsonObject {
  const latest = entries.at(-1);
  return cleanObject({
    reports: entries.length,
    releases: uniqueStrings(entries.map((entry) => entry.releaseId)).length,
    agents: uniqueStrings(entries.map((entry) => entry.agentId)).length,
    environments: uniqueStrings(entries.map((entry) => entry.environment)).length,
    alerts: alerts.length,
    criticalAlerts: alerts.filter((alert) => alert.severity === "critical").length,
    warningAlerts: alerts.filter((alert) => alert.severity === "warning").length,
    releaseDriftAlerts: alerts.filter((alert) => alert.kind === "release_drift").length,
    targetRegressionAlerts: alerts.filter((alert) => alert.kind === "target_regression").length,
    adapterReadinessRegressionAlerts: alerts.filter((alert) => alert.kind === "adapter_readiness_regression").length,
    missingTargetAlerts: alerts.filter((alert) => alert.kind === "missing_target").length,
    newTargetAlerts: alerts.filter((alert) => alert.kind === "new_target").length,
    latestReady: latest?.ready,
    latestFindings: latest?.findings,
    latestGeneratedAt: latest?.generatedAt
  });
}

function deploymentDriftSeverityRank(severity: AgentReleaseDeploymentDriftSeverity): number {
  switch (severity) {
    case "info": return 0;
    case "warning": return 1;
    case "critical": return 2;
  }
}

function filterDeploymentDriftReports(
  reports: readonly AgentReleaseDeploymentDriftReport[],
  filter: AgentReleaseDeploymentDriftReportFilter
): AgentReleaseDeploymentDriftReport[] {
  const filtered = sortedDeploymentDriftReports(reports).filter((report) =>
    (filter.releaseId === undefined || report.releaseId === filter.releaseId) &&
    (filter.agentId === undefined || report.agentId === filter.agentId) &&
    (filter.environment === undefined || report.environment === filter.environment)
  );
  return filter.limit !== undefined && filter.limit > 0 ? filtered.slice(-Math.floor(filter.limit)) : filtered;
}

function sortedDeploymentDriftReports(reports: readonly AgentReleaseDeploymentDriftReport[]): AgentReleaseDeploymentDriftReport[] {
  return [...reports].sort((left, right) => left.generatedAt.localeCompare(right.generatedAt) || left.id.localeCompare(right.id));
}

function deploymentHealthRank(status: AgentDeploymentHealthStatus | AgentDeploymentTargetStatus): number {
  switch (status) {
    case "ready": return 3;
    case "degraded": return 2;
    case "failed": return 1;
    case "planned": return 0;
  }
}

function deploymentTargetIdFromEvidence(evidence: { readonly id: string; readonly metadata?: JsonObject | undefined }): string {
  const id = evidence.metadata?.id;
  return typeof id === "string" && id.trim() ? id : evidence.id.replace(/^deployment_/, "");
}

function deploymentStatusFromEvidence(evidence: {
  readonly status?: string | undefined;
  readonly passed?: boolean | undefined;
  readonly metadata?: JsonObject | undefined;
}): AgentDeploymentHealthStatus | AgentDeploymentTargetStatus | undefined {
  const health = evidence.metadata?.deploymentHealth;
  if (isJsonObject(health) && typeof health.status === "string" && isDeploymentHealthStatus(health.status)) {
    return health.status;
  }
  if (isDeploymentHealthStatus(evidence.status)) {
    return evidence.status;
  }
  if (evidence.passed === true) return "ready";
  if (evidence.passed === false) return "failed";
  return undefined;
}

function isDeploymentHealthStatus(value: unknown): value is AgentDeploymentHealthStatus {
  return value === "ready" || value === "degraded" || value === "failed" || value === "planned";
}

function deploymentAdapterReadinessFinding(
  target: AgentDeploymentTarget,
  kind: AgentDeploymentAdapterReadinessFindingKind,
  severity: AgentDeploymentAdapterReadinessSeverity,
  summary: string,
  metadata?: JsonObject
): AgentDeploymentAdapterReadinessFinding {
  const fingerprint = stableFingerprint(cleanObject({
    targetId: target.id,
    kind,
    severity,
    summary,
    metadata
  }));
  return cleanObject({
    id: `deployment_adapter_finding_${slugId(target.id)}_${fingerprint.slice(0, 10)}`,
    kind,
    severity,
    summary,
    metadata
  }) as unknown as AgentDeploymentAdapterReadinessFinding;
}

function deploymentAdapterReadinessFindingToJson(finding: AgentDeploymentAdapterReadinessFinding): JsonObject {
  return cleanObject({
    id: finding.id,
    kind: finding.kind,
    severity: finding.severity,
    summary: finding.summary,
    metadata: finding.metadata
  });
}

function deploymentAdapterReadinessStatus(
  findings: readonly AgentDeploymentAdapterReadinessFinding[]
): AgentDeploymentAdapterReadinessStatus {
  if (findings.some((finding) => finding.severity === "critical")) {
    return "failed";
  }
  if (findings.some((finding) => finding.severity === "warning")) {
    return "degraded";
  }
  return "ready";
}

function deploymentTargetStatusFromAdapterReadiness(
  current: AgentDeploymentTargetStatus,
  readiness: AgentDeploymentAdapterReadiness
): AgentDeploymentTargetStatus {
  if (readiness.status === "failed") return "failed";
  if (readiness.status === "degraded" && current === "ready") return "degraded";
  if (readiness.status === "ready" && current === "planned") return "ready";
  return current;
}

function uniqueDeploymentCapabilities(
  values: readonly AgentDeploymentAdapterCapability[]
): AgentDeploymentAdapterCapability[] {
  return [...new Set(values)].sort();
}

function deploymentHealthCheckId(target: AgentDeploymentTarget, checkedAt: string): string {
  return `deployment_health_${slugId(target.id)}_${slugId(checkedAt).slice(0, 16)}`;
}

function deploymentTargetStatusFromHealth(health: AgentDeploymentHealthCheckResult): AgentDeploymentTargetStatus {
  if (health.status === "ready") return "ready";
  if (health.status === "planned") return "planned";
  if (health.status === "degraded") return "degraded";
  return "failed";
}

function expectedStatusPasses(actual: number, expected: number | readonly number[] | undefined): boolean {
  if (expected === undefined) {
    return actual >= 200 && actual < 400;
  }
  const values = Array.isArray(expected) ? expected : [expected];
  return values.includes(actual);
}

function expectedStatusJson(value: number | readonly number[] | undefined): JsonValue | undefined {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === "number" ? value : [...value];
}

function expectedBodyList(value: string | readonly string[] | undefined): string[] {
  if (value === undefined) {
    return [];
  }
  return (Array.isArray(value) ? value : [value]).filter((item) => item.trim()).map((item) => item.trim());
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function jsonBoolean(value: JsonValue | undefined): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function jsonStringArray(value: JsonValue | undefined): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items = value.filter((item): item is string => typeof item === "string");
  return items.length > 0 ? items : undefined;
}

function deploymentTargetKindFromUnknown(value: JsonValue | undefined): AgentDeploymentTargetKind | undefined {
  const kind = stringValue(value);
  if (
    kind === "local_server" ||
    kind === "docker" ||
    kind === "kubernetes" ||
    kind === "serverless" ||
    kind === "browser" ||
    kind === "telephony" ||
    kind === "custom"
  ) {
    return kind;
  }
  return undefined;
}

function deploymentTargetStatusFromUnknown(value: JsonValue | undefined): AgentDeploymentTargetStatus {
  const status = stringValue(value);
  if (status === "ready" || status === "degraded" || status === "failed" || status === "planned") {
    return status;
  }
  return "ready";
}

function slugId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "target";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cleanObject(value: Record<string, JsonValue | undefined>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const object = value as Record<string, JsonValue>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Imports are hoisted; this one sits last so the lines above keep their numbers.
import { storedAlertDeliveryPlan } from "./alert-http-post.js";
import { textStart } from "./society-text-cut.js";
