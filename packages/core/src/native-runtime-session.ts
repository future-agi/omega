import { createHash } from "node:crypto";
import {
  reviewCommunicationTrace,
  summarizeCommunicationTrace,
  type CommunicationTraceReviewStatus
} from "./communication-trace-summary.js";
import { nowIso } from "./id.js";
import { type RealtimeEvent } from "./realtime.js";
import { buildRealtimeReplay, summarizeRealtimeTransportDiagnostics, type RealtimeReplay } from "./realtime-replay.js";
import { workflowRunApprovalRequests, type WorkflowRunRecord } from "./workflow-runs.js";
import type { OmegaRuntimeAdapterInvocationRecord } from "./runtime-adapters.js";
import type { ContentPart, JsonObject, JsonValue, Modality, TraceEvent } from "./types.js";

export const OMEGA_NATIVE_RUNTIME_SESSION_PROTOCOL = "omega-native-runtime-session/v0" as const;

export type OmegaNativeRuntimeSessionStatus =
  | "active"
  | "waiting"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "closed"
  | "mixed"
  | "unknown";

export type OmegaNativeRuntimeSessionFindingSeverity = "info" | "warning" | "critical";

export interface OmegaNativeRuntimeSessionFinding {
  readonly id: string;
  readonly severity: OmegaNativeRuntimeSessionFindingSeverity;
  readonly code: string;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface OmegaNativeRuntimeSessionRealtimeSummary {
  readonly eventCount: number;
  readonly turnCount: number;
  readonly signalCount: number;
  readonly status: RealtimeReplay["status"];
  readonly transportStatsSampleCount: number;
  readonly transportProviders: readonly string[];
  readonly participants: readonly string[];
  readonly tracks: readonly string[];
  readonly dispatchIds: readonly string[];
  readonly jobIds: readonly string[];
}

export interface OmegaNativeRuntimeSessionWorkflowSummary {
  readonly runCount: number;
  readonly succeededRuns: number;
  readonly failedRuns: number;
  readonly waitingRuns: number;
  readonly checkpointCount: number;
  readonly streamEventCount: number;
  readonly pendingApprovals: number;
}

export interface OmegaNativeRuntimeSessionAdapterSummary {
  readonly invocationCount: number;
  readonly succeededInvocations: number;
  readonly failedInvocations: number;
  readonly waitingInvocations: number;
  readonly parentedInvocations: number;
  readonly lineageFamilyCount: number;
  readonly lineageEdgeCount: number;
  readonly adapterIds: readonly string[];
  readonly operations: readonly string[];
  readonly rootInvocationIds: readonly string[];
  readonly parentInvocationIds: readonly string[];
  readonly childInvocationRefs: readonly string[];
  readonly unresolvedChildInvocationRefs: readonly string[];
}

export interface OmegaNativeRuntimeSessionCommunicationSummary {
  readonly eventCount: number;
  readonly peerCount: number;
  readonly routeCount: number;
  readonly messageCount: number;
  readonly taskCount: number;
  readonly contextLeaseCount: number;
  readonly commitmentCount: number;
  readonly negotiationCount: number;
  readonly societyCount: number;
  readonly deliberationCount: number;
  readonly decisionCount: number;
  readonly societyResolutionReceipts: number;
  readonly blockedSocietyResolutionReceipts: number;
  readonly reviewStatus: CommunicationTraceReviewStatus;
  readonly reviewScore: number;
  readonly requiredActions: readonly string[];
  readonly recommendedActions: readonly string[];
}

export interface OmegaNativeRuntimeSessionRecord {
  readonly protocol: typeof OMEGA_NATIVE_RUNTIME_SESSION_PROTOCOL;
  readonly id: string;
  readonly sessionId: string;
  readonly status: OmegaNativeRuntimeSessionStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly fingerprint: string;
  readonly modalities: readonly Modality[];
  readonly agentIds: readonly string[];
  readonly workflowIds: readonly string[];
  readonly workflowRunIds: readonly string[];
  readonly runtimeRunIds: readonly string[];
  readonly runtimeAdapterInvocationIds: readonly string[];
  readonly traceRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly realtime: OmegaNativeRuntimeSessionRealtimeSummary;
  readonly workflow: OmegaNativeRuntimeSessionWorkflowSummary;
  readonly adapters: OmegaNativeRuntimeSessionAdapterSummary;
  readonly communication: OmegaNativeRuntimeSessionCommunicationSummary;
  readonly findings: readonly OmegaNativeRuntimeSessionFinding[];
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaNativeRuntimeSessionRecordInput {
  readonly id?: string;
  readonly sessionId?: string;
  readonly realtimeEvents?: readonly RealtimeEvent[];
  readonly realtimeReplay?: RealtimeReplay;
  readonly workflowRuns?: readonly WorkflowRunRecord[];
  readonly runtimeAdapterInvocations?: readonly OmegaRuntimeAdapterInvocationRecord[];
  readonly traceEvents?: readonly TraceEvent[];
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface OmegaNativeRuntimeSessionRecordSummary {
  readonly id: string;
  readonly protocol: typeof OMEGA_NATIVE_RUNTIME_SESSION_PROTOCOL;
  readonly sessionId: string;
  readonly status: OmegaNativeRuntimeSessionStatus;
  readonly modalities: readonly Modality[];
  readonly agents: number;
  readonly workflowRuns: number;
  readonly realtimeTurns: number;
  readonly runtimeAdapterInvocations: number;
  readonly runtimeAdapterLineageFamilies: number;
  readonly runtimeAdapterLineageEdges: number;
  readonly unresolvedRuntimeAdapterChildRefs: number;
  readonly communicationEvents: number;
  readonly communicationReviewStatus: CommunicationTraceReviewStatus;
  readonly checkpoints: number;
  readonly pendingApprovals: number;
  readonly traces: number;
  readonly findings: number;
  readonly updatedAt: string;
}

export function createOmegaNativeRuntimeSessionRecord(input: CreateOmegaNativeRuntimeSessionRecordInput): OmegaNativeRuntimeSessionRecord {
  const realtimeEvents = [...(input.realtimeEvents ?? [])];
  const replay = input.realtimeReplay ?? buildRealtimeReplay(realtimeEvents, input.sessionId);
  const workflowRuns = [...(input.workflowRuns ?? [])];
  const adapterInvocations = [...(input.runtimeAdapterInvocations ?? [])];
  const sessionId = input.sessionId ?? replay.sessionId ?? workflowRuns[0]?.input.sessionId ?? adapterInvocations[0]?.invocation.conversationId ?? "unknown";
  const createdAt = input.createdAt ?? earliestTimestamp([
    replay.startedAt,
    ...workflowRuns.map((run) => run.createdAt),
    ...adapterInvocations.map((record) => record.startedAt)
  ]) ?? nowIso();
  const updatedAt = input.updatedAt ?? latestTimestamp([
    replay.closedAt,
    ...replay.timeline.map((event) => event.timestamp),
    ...workflowRuns.map((run) => run.updatedAt),
    ...adapterInvocations.map((record) => record.completedAt ?? record.startedAt)
  ]) ?? createdAt;
  const realtime = realtimeSummary(realtimeEvents, replay, sessionId);
  const workflow = workflowSummary(workflowRuns);
  const adapters = adapterSummary(adapterInvocations);
  const modalities = uniqueModalities([
    ...modalitiesFromRealtimeEvents(realtimeEvents),
    ...workflowRuns.flatMap(modalitiesFromWorkflowRun),
    ...adapterInvocations.flatMap(modalitiesFromAdapterInvocation)
  ]);
  const runtimeRunIds = uniqueStrings([
    ...replay.turns.map((turn) => turn.runId).filter(isString),
    ...workflowRuns.flatMap((run) => run.run.steps.map((step) => step.runtimeRunId).filter(isString))
  ]);
  const traceRefs = uniqueStrings([
    ...replay.turns.map((turn) => turn.traceId).filter(isString),
    ...workflowRuns.map((run) => run.traceId),
    ...adapterInvocations.flatMap((record) => record.invocation.traceRefs ?? [])
  ]);
  const workflowRunIds = uniqueStrings(workflowRuns.map((run) => run.id));
  const adapterInvocationIds = uniqueStrings(adapterInvocations.map((record) => record.invocation.id));
  const workflowIds = uniqueStrings(workflowRuns.map((run) => run.workflowId));
  const agentIds = uniqueStrings([
    ...realtimeEvents.map((event) => stringFromJson(event.data, "agentId")).filter(isString),
    ...workflowRuns.flatMap((run) => workflowAgentIds(run)),
    ...adapterInvocations.map((record) => stringFromJson(record.invocation.metadata, "agentId")).filter(isString)
  ]);
  const evidenceRefs = uniqueStrings([
    ...(input.evidenceRefs ?? []),
    ...workflowRunIds.map((id) => `workflow-run:${id}`),
    ...adapterInvocationIds.map((id) => `runtime-adapter-invocation:${id}`),
    ...(realtime.eventCount > 0 ? [`realtime-session:${sessionId}`] : [])
  ]);
  const status = nativeRuntimeSessionStatus({ replay, workflowRuns, adapterInvocations });
  const communication = communicationSummary(
    communicationTraceEventsForSession(input.traceEvents ?? [], {
      sessionId,
      traceRefs,
      workflowRunIds,
      runtimeRunIds,
      adapterInvocationIds
    })
  );
  const findings = nativeRuntimeSessionFindings({
    realtime,
    workflow,
    adapters,
    communication,
    modalities,
    traceRefs,
    status
  });
  const summary = {
    protocol: OMEGA_NATIVE_RUNTIME_SESSION_PROTOCOL,
    sessionId,
    status,
    modalities,
    realtimeTurns: realtime.turnCount,
    realtimeEvents: realtime.eventCount,
    workflowRuns: workflow.runCount,
    checkpoints: workflow.checkpointCount,
    pendingApprovals: workflow.pendingApprovals,
    runtimeAdapterInvocations: adapters.invocationCount,
    runtimeAdapterLineageFamilies: adapters.lineageFamilyCount,
    runtimeAdapterLineageEdges: adapters.lineageEdgeCount,
    unresolvedRuntimeAdapterChildRefs: adapters.unresolvedChildInvocationRefs.length,
    communicationEvents: communication.eventCount,
    communicationReviewStatus: communication.reviewStatus,
    traces: traceRefs.length,
    evidenceRefs: evidenceRefs.length,
    findings: findings.length
  };
  const fingerprint = stableFingerprint({
    sessionId,
    status,
    modalities,
    workflowRunIds,
    runtimeRunIds,
    adapterInvocationIds,
    traceRefs,
    evidenceRefs,
    adapters: cleanObject(adapters),
    communication: cleanObject(communication),
    summary
  });

  return cleanObject({
    protocol: OMEGA_NATIVE_RUNTIME_SESSION_PROTOCOL,
    id: input.id ?? `native_runtime_session_${sanitizeId(sessionId)}_${fingerprint.slice(0, 12)}`,
    sessionId,
    status,
    createdAt,
    updatedAt,
    fingerprint,
    modalities,
    agentIds,
    workflowIds,
    workflowRunIds,
    runtimeRunIds,
    runtimeAdapterInvocationIds: adapterInvocationIds,
    traceRefs,
    evidenceRefs,
    realtime,
    workflow,
    adapters,
    communication,
    findings,
    summary,
    metadata: input.metadata
  }) as unknown as OmegaNativeRuntimeSessionRecord;
}

export function summarizeOmegaNativeRuntimeSessionRecord(record: OmegaNativeRuntimeSessionRecord): OmegaNativeRuntimeSessionRecordSummary {
  return {
    id: record.id,
    protocol: record.protocol,
    sessionId: record.sessionId,
    status: record.status,
    modalities: [...record.modalities],
    agents: record.agentIds.length,
    workflowRuns: record.workflow.runCount,
    realtimeTurns: record.realtime.turnCount,
    runtimeAdapterInvocations: record.adapters.invocationCount,
    runtimeAdapterLineageFamilies: record.adapters.lineageFamilyCount,
    runtimeAdapterLineageEdges: record.adapters.lineageEdgeCount,
    unresolvedRuntimeAdapterChildRefs: record.adapters.unresolvedChildInvocationRefs.length,
    communicationEvents: record.communication.eventCount,
    communicationReviewStatus: record.communication.reviewStatus,
    checkpoints: record.workflow.checkpointCount,
    pendingApprovals: record.workflow.pendingApprovals,
    traces: record.traceRefs.length,
    findings: record.findings.length,
    updatedAt: record.updatedAt
  };
}

export function omegaNativeRuntimeSessionRecordToJson(record: OmegaNativeRuntimeSessionRecord): JsonObject {
  return cleanObject(record) as JsonObject;
}

function realtimeSummary(events: readonly RealtimeEvent[], replay: RealtimeReplay, sessionId: string): OmegaNativeRuntimeSessionRealtimeSummary {
  const diagnostics = summarizeRealtimeTransportDiagnostics(events, sessionId);
  const diagnosticsJson = diagnostics as unknown as JsonObject;
  return {
    eventCount: events.length || replay.timeline.length,
    turnCount: replay.turns.length,
    signalCount: replay.signals.length,
    status: replay.status,
    transportStatsSampleCount: numberFromJson(diagnosticsJson, "transportStatsSampleCount") ?? 0,
    transportProviders: stringArrayFromJson(diagnosticsJson, "transportProviders"),
    participants: stringArrayFromJson(diagnosticsJson, "participants"),
    tracks: stringArrayFromJson(diagnosticsJson, "tracks"),
    dispatchIds: stringArrayFromJson(diagnosticsJson, "dispatchIds"),
    jobIds: stringArrayFromJson(diagnosticsJson, "jobIds")
  };
}

function workflowSummary(runs: readonly WorkflowRunRecord[]): OmegaNativeRuntimeSessionWorkflowSummary {
  return {
    runCount: runs.length,
    succeededRuns: runs.filter((run) => run.status === "succeeded").length,
    failedRuns: runs.filter((run) => run.status === "failed").length,
    waitingRuns: runs.filter((run) => run.status === "waiting").length,
    checkpointCount: runs.reduce((total, run) => total + run.run.checkpoints.length, 0),
    streamEventCount: runs.reduce((total, run) => total + run.streamEvents.length, 0),
    pendingApprovals: runs.reduce((total, run) => total + workflowRunApprovalRequests(run).length, 0)
  };
}

function adapterSummary(records: readonly OmegaRuntimeAdapterInvocationRecord[]): OmegaNativeRuntimeSessionAdapterSummary {
  const invocationIds = new Set(records.map((record) => record.invocation.id));
  const rootInvocationIds = uniqueStrings(records.map((record) => record.invocation.rootInvocationId).filter(isString));
  const parentInvocationIds = uniqueStrings(records.map((record) => record.invocation.parentInvocationId).filter(isString));
  const childInvocationRefs = uniqueStrings(records.flatMap((record) => record.invocation.childInvocationRefs ?? []));
  const lineageFamilyIds = uniqueStrings(records.flatMap((record) => [
    record.invocation.rootInvocationId,
    record.invocation.parentInvocationId !== undefined && record.invocation.rootInvocationId === undefined ? record.invocation.parentInvocationId : undefined
  ].filter(isString)));
  const unresolvedChildInvocationRefs = childInvocationRefs.filter((ref) => !invocationIds.has(ref));
  const parentedInvocations = records.filter((record) => record.invocation.parentInvocationId !== undefined).length;
  return {
    invocationCount: records.length,
    succeededInvocations: records.filter((record) => record.status === "succeeded").length,
    failedInvocations: records.filter((record) => record.status === "failed" || record.status === "timed_out" || record.status === "cancelled").length,
    waitingInvocations: records.filter((record) => record.status === "waiting" || record.status === "running" || record.status === "accepted").length,
    parentedInvocations,
    lineageFamilyCount: lineageFamilyIds.length,
    lineageEdgeCount: parentedInvocations + childInvocationRefs.length,
    adapterIds: uniqueStrings(records.map((record) => record.adapterId)),
    operations: uniqueStrings(records.map((record) => record.operation)),
    rootInvocationIds,
    parentInvocationIds,
    childInvocationRefs,
    unresolvedChildInvocationRefs
  };
}

function communicationSummary(events: readonly TraceEvent[]): OmegaNativeRuntimeSessionCommunicationSummary {
  const summary = summarizeCommunicationTrace(events);
  const review = reviewCommunicationTrace(events);
  return {
    eventCount: summary.total,
    peerCount: summary.peers.length,
    routeCount: summary.edges.length,
    messageCount: summary.counts.messages,
    taskCount: summary.counts.tasks,
    contextLeaseCount: summary.counts.leases,
    commitmentCount: summary.counts.commitments,
    negotiationCount: summary.counts.negotiations,
    societyCount: summary.counts.societies,
    deliberationCount: summary.counts.deliberations,
    decisionCount: summary.counts.decisions,
    societyResolutionReceipts: summary.counts.societyResolutionReceipts,
    blockedSocietyResolutionReceipts: summary.counts.blockedSocietyResolutionReceipts,
    reviewStatus: review.status,
    reviewScore: review.score,
    requiredActions: review.actions.filter((action) => action.severity === "required").map((action) => action.kind),
    recommendedActions: review.actions.filter((action) => action.severity === "recommended").map((action) => action.kind)
  };
}

function communicationTraceEventsForSession(
  events: readonly TraceEvent[],
  context: {
    readonly sessionId: string;
    readonly traceRefs: readonly string[];
    readonly workflowRunIds: readonly string[];
    readonly runtimeRunIds: readonly string[];
    readonly adapterInvocationIds: readonly string[];
  }
): TraceEvent[] {
  if (events.length === 0) {
    return [];
  }
  const traceRefs = new Set(context.traceRefs);
  const runRefs = new Set([
    ...context.workflowRunIds,
    ...context.runtimeRunIds,
    ...context.adapterInvocationIds
  ]);
  return events.filter((event) =>
    traceRefs.has(event.traceId) ||
    runRefs.has(event.runId) ||
    jsonContainsString(event.data, context.sessionId)
  );
}

function nativeRuntimeSessionStatus(input: {
  readonly replay: RealtimeReplay;
  readonly workflowRuns: readonly WorkflowRunRecord[];
  readonly adapterInvocations: readonly OmegaRuntimeAdapterInvocationRecord[];
}): OmegaNativeRuntimeSessionStatus {
  if (input.workflowRuns.some((run) => run.status === "failed") ||
    input.adapterInvocations.some((record) => record.status === "failed" || record.status === "timed_out")) {
    return "failed";
  }
  if (input.workflowRuns.some((run) => run.status === "waiting") ||
    input.adapterInvocations.some((record) => record.status === "waiting" || record.status === "running" || record.status === "accepted")) {
    return "waiting";
  }
  if (input.replay.status === "interrupted" || input.replay.turns.some((turn) => turn.interrupted)) {
    return "interrupted";
  }
  if (input.replay.status === "active" || input.replay.status === "responding") {
    return "active";
  }
  if (input.workflowRuns.length > 0 && input.workflowRuns.every((run) => run.status === "succeeded") &&
    input.adapterInvocations.every((record) => record.status === "succeeded")) {
    return "succeeded";
  }
  if (input.replay.status === "closed") {
    return "closed";
  }
  if (input.replay.timeline.length > 0) {
    return "active";
  }
  return "unknown";
}

function nativeRuntimeSessionFindings(input: {
  readonly realtime: OmegaNativeRuntimeSessionRealtimeSummary;
  readonly workflow: OmegaNativeRuntimeSessionWorkflowSummary;
  readonly adapters: OmegaNativeRuntimeSessionAdapterSummary;
  readonly communication: OmegaNativeRuntimeSessionCommunicationSummary;
  readonly modalities: readonly Modality[];
  readonly traceRefs: readonly string[];
  readonly status: OmegaNativeRuntimeSessionStatus;
}): OmegaNativeRuntimeSessionFinding[] {
  const findings: OmegaNativeRuntimeSessionFinding[] = [];
  if (input.realtime.eventCount === 0) {
    findings.push(runtimeFinding("missing_realtime_events", "warning", "No realtime room or transport events are attached to this runtime session."));
  }
  if (input.workflow.runCount === 0) {
    findings.push(runtimeFinding("missing_workflow_run", "warning", "No checkpointed workflow graph run is attached to this runtime session."));
  }
  if (input.workflow.runCount > 0 && input.workflow.checkpointCount === 0) {
    findings.push(runtimeFinding("missing_workflow_checkpoints", "critical", "Workflow graph evidence has no checkpoints."));
  }
  if (input.adapters.failedInvocations > 0) {
    findings.push(runtimeFinding("runtime_adapter_failed", "critical", `${input.adapters.failedInvocations} runtime adapter invocation${input.adapters.failedInvocations === 1 ? "" : "s"} failed.`));
  }
  if (input.adapters.unresolvedChildInvocationRefs.length > 0) {
    findings.push(runtimeFinding(
      "runtime_adapter_child_lineage_unresolved",
      "warning",
      `${input.adapters.unresolvedChildInvocationRefs.length} child runtime adapter invocation ref${input.adapters.unresolvedChildInvocationRefs.length === 1 ? "" : "s"} missing from this runtime session.`,
      { childInvocationRefs: [...input.adapters.unresolvedChildInvocationRefs] }
    ));
  }
  if (input.adapters.invocationCount > 1 && input.adapters.lineageEdgeCount === 0) {
    findings.push(runtimeFinding("runtime_adapter_lineage_missing", "warning", "Runtime session has multiple adapter invocations without parent/root/child lineage evidence."));
  }
  if (input.workflow.runCount + input.adapters.invocationCount > 0 && input.communication.eventCount === 0) {
    findings.push(runtimeFinding("missing_agent_communication_trace", "critical", "No native agent-to-agent protocol events are attached to this runtime session."));
  }
  if (input.communication.reviewStatus === "blocked") {
    findings.push(runtimeFinding("agent_communication_blocked", "critical", "Agent-to-agent communication review is blocked for this runtime session."));
  }
  if (input.communication.reviewStatus === "watch") {
    findings.push(runtimeFinding("agent_communication_watch", "warning", "Agent-to-agent communication review needs operator attention before promotion."));
  }
  if (input.traceRefs.length === 0) {
    findings.push(runtimeFinding("missing_trace_refs", "critical", "No trace refs are attached to the runtime session."));
  }
  if (!input.modalities.includes("audio") && !input.modalities.includes("video") && !input.modalities.includes("image")) {
    findings.push(runtimeFinding("text_only_session", "info", "Runtime session is text-only; multimodal transport has not been exercised."));
  }
  if (input.status === "waiting" && input.workflow.pendingApprovals > 0) {
    findings.push(runtimeFinding("pending_human_approval", "warning", `${input.workflow.pendingApprovals} workflow approval${input.workflow.pendingApprovals === 1 ? "" : "s"} pending.`));
  }
  return findings;
}

function runtimeFinding(
  code: string,
  severity: OmegaNativeRuntimeSessionFindingSeverity,
  summary: string,
  metadata?: JsonObject
): OmegaNativeRuntimeSessionFinding {
  return {
    id: `runtime_session_finding_${code}`,
    severity,
    code,
    summary,
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function modalitiesFromRealtimeEvents(events: readonly RealtimeEvent[]): Modality[] {
  return events.flatMap((event) => {
    if (event.kind !== "realtime.input.appended") return [];
    const part = objectFromJson(event.data, "part");
    const type = stringFromJson(part, "type");
    return isModality(type) ? [type] : [];
  });
}

function modalitiesFromWorkflowRun(record: WorkflowRunRecord): Modality[] {
  return [
    ...modalitiesFromValue(record.input.input),
    ...modalitiesFromValue(record.run.output),
    ...record.run.steps.flatMap((step) => [
      ...modalitiesFromValue(step.input),
      ...modalitiesFromValue(step.output)
    ])
  ];
}

function modalitiesFromAdapterInvocation(record: OmegaRuntimeAdapterInvocationRecord): Modality[] {
  return [
    ...modalitiesFromValue(record.invocation.input),
    ...modalitiesFromValue(record.invocation.output)
  ];
}

function modalitiesFromValue(value: unknown): Modality[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => isContentPart(item) ? [item.type] : modalitiesFromValue(item));
  }
  if (isContentPart(value)) {
    return [value.type];
  }
  if (typeof value === "string") {
    return ["text"];
  }
  if (isJsonObject(value)) {
    return Object.values(value).flatMap((item) => modalitiesFromValue(item));
  }
  return [];
}

function workflowAgentIds(record: WorkflowRunRecord): string[] {
  return uniqueStrings(record.workflow.nodes.flatMap((node) => {
    const config = isJsonObject(node.config) ? node.config : undefined;
    const inlineAgent = objectFromJson(config, "agent");
    return [
      stringFromJson(config, "agentId"),
      stringFromJson(inlineAgent, "id")
    ].filter(isString);
  }));
}

function earliestTimestamp(values: readonly (string | undefined)[]): string | undefined {
  return values.filter(isString).sort((left, right) => left.localeCompare(right))[0];
}

function latestTimestamp(values: readonly (string | undefined)[]): string | undefined {
  return values.filter(isString).sort((left, right) => right.localeCompare(left))[0];
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter(Boolean))].sort();
}

function uniqueModalities(values: readonly Modality[]): Modality[] {
  return [...new Set(values)].sort();
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function sanitizeId(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9_.:-]+/g, "_").replace(/^_+|_+$/g, "") || "session";
}

function cleanObject(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value ?? {})) as JsonObject;
}

function isModality(value: unknown): value is Modality {
  return value === "text" || value === "image" || value === "audio" || value === "video" || value === "file" || value === "event";
}

function isContentPart(value: unknown): value is ContentPart {
  return isJsonObject(value) && isModality(value.type);
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function stringFromJson(value: JsonObject | undefined, key: string): string | undefined {
  const item = value?.[key];
  return typeof item === "string" ? item : undefined;
}

function numberFromJson(value: JsonObject | undefined, key: string): number | undefined {
  const item = value?.[key];
  return typeof item === "number" && Number.isFinite(item) ? item : undefined;
}

function stringArrayFromJson(value: JsonObject | undefined, key: string): string[] {
  const item = value?.[key];
  return Array.isArray(item) ? item.filter(isString) : [];
}

function objectFromJson(value: JsonObject | undefined, key: string): JsonObject | undefined {
  const item = value?.[key];
  return isJsonObject(item) ? item : undefined;
}

function jsonContainsString(value: JsonValue | undefined, needle: string): boolean {
  if (needle.length === 0 || value === undefined || value === null) {
    return false;
  }
  if (typeof value === "string") {
    return value === needle;
  }
  if (typeof value !== "object") {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => jsonContainsString(item, needle));
  }
  return Object.values(value).some((item) => jsonContainsString(item, needle));
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
