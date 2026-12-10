import {
  isOmegaDelegatedWorkerSupervisorPoolReceipt,
  omegaDelegatedWorkDispatchPlanToMailboxInputs,
  type AgentMailboxDelivery,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkArtifactRecord
} from "@omega/core";

type DispatchPlanMailboxInputs = ReturnType<typeof omegaDelegatedWorkDispatchPlanToMailboxInputs>;

export interface DelegatedWorkDispatchLearnedPolicy {
  readonly source: "profile" | "memory";
  readonly sourceRecordId: string;
  readonly profileId?: string;
  readonly profileRecordId?: string;
  readonly memoryRecordId?: string;
  readonly workerAdapterRoutes: ReadonlyMap<string, string>;
  readonly workerExecutionMode?: "parallel" | "sequential";
  readonly workerConcurrency?: number;
  readonly workerMaxRetries?: number;
  readonly workerRuntimeAdmissions: readonly JsonObject[];
  readonly workerRouteMetadata: ReadonlyMap<string, JsonObject>;
  readonly sourceDispatchRunRecordIds: readonly string[];
  readonly sourceSupervisorPoolRecordIds: readonly string[];
}

export interface DelegatedWorkWorkerRuntimeAdmissionRouteResolution {
  readonly workerAdapterRoutes: ReadonlyMap<string, string>;
  readonly workerRouteMetadata: ReadonlyMap<string, JsonObject>;
  readonly workerRuntimeAdmissions: readonly JsonObject[];
}

export interface DelegatedWorkWorkerRuntimeAdmissionRouteResolutionOptions {
  readonly skipAutoWorkerIds?: ReadonlySet<string>;
}

export function delegatedWorkDispatchLearnedPolicyFromMetadata(input: {
  readonly source: "profile" | "memory";
  readonly sourceRecordId: string;
  readonly profileId?: string;
  readonly profileRecordId?: string;
  readonly memoryRecordId?: string;
  readonly metadata?: JsonObject;
}): DelegatedWorkDispatchLearnedPolicy {
  const dispatchPolicy = isJsonObject(input.metadata?.dispatchPolicy) ? input.metadata.dispatchPolicy : undefined;
  const supervisorPoolPolicy = isJsonObject(input.metadata?.supervisorPoolPolicy) ? input.metadata.supervisorPoolPolicy : undefined;
  const learnedPolicy = dispatchPolicy ?? supervisorPoolPolicy;
  const learnedPolicyField = dispatchPolicy !== undefined ? "dispatchPolicy" : "supervisorPoolPolicy";
  if (learnedPolicy === undefined) {
    throw new Error(`Delegated-work ${input.source} record does not contain dispatchPolicy or supervisorPoolPolicy metadata.`);
  }
  const workerAdapterRoutes = delegatedWorkDispatchPolicyRoutesFromMetadata(learnedPolicy);
  const workerExecutionMode = delegatedWorkDispatchPolicyExecutionMode(learnedPolicy.workerExecutionMode);
  const workerConcurrency = delegatedWorkDispatchPolicyConcurrency(learnedPolicy.workerConcurrency);
  const retryPolicy = isJsonObject(learnedPolicy.retryPolicy) ? learnedPolicy.retryPolicy : undefined;
  const workerMaxRetries = delegatedWorkDispatchPolicyRetryLimit(
    learnedPolicy.workerMaxRetries ?? learnedPolicy.maxRetries ?? retryPolicy?.maxRetries
  );
  const workerRuntimeAdmissions = delegatedWorkWorkerRuntimeAdmissionSummariesFromMetadata(learnedPolicy);
  const workerRouteMetadata = delegatedWorkWorkerRuntimeAdmissionRouteMetadataFromSummaries(workerRuntimeAdmissions);
  const sourceDispatchRunRecordIds = stringArray(learnedPolicy.sourceDispatchRunRecordIds);
  const sourceSupervisorPoolRecordIds = stringArray(learnedPolicy.sourceSupervisorPoolRecordIds);
  if (
    workerAdapterRoutes.size === 0 &&
    workerExecutionMode === undefined &&
    workerConcurrency === undefined &&
    workerMaxRetries === undefined &&
    workerRuntimeAdmissions.length === 0
  ) {
    throw new Error(`Delegated-work ${input.source} record ${learnedPolicyField} has no applicable routes or concurrency hints.`);
  }
  return {
    source: input.source,
    sourceRecordId: input.sourceRecordId,
    ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
    ...(input.profileRecordId !== undefined ? { profileRecordId: input.profileRecordId } : {}),
    ...(input.memoryRecordId !== undefined ? { memoryRecordId: input.memoryRecordId } : {}),
    workerAdapterRoutes,
    ...(workerExecutionMode !== undefined ? { workerExecutionMode } : {}),
    ...(workerConcurrency !== undefined ? { workerConcurrency } : {}),
    ...(workerMaxRetries !== undefined ? { workerMaxRetries } : {}),
    workerRuntimeAdmissions,
    workerRouteMetadata,
    sourceDispatchRunRecordIds,
    sourceSupervisorPoolRecordIds
  };
}

export function delegatedWorkMergeWorkerAdapterRoutes(
  explicitRoutes: ReadonlyMap<string, string>,
  learnedRoutes: ReadonlyMap<string, string> | undefined
): Map<string, string> {
  const routes = new Map<string, string>(learnedRoutes ?? []);
  for (const [workerId, adapterRecordId] of explicitRoutes) {
    routes.set(workerId, adapterRecordId);
  }
  return routes;
}

export function delegatedWorkAssertCompatibleWorkerAdapterRoutes(
  primaryRoutes: ReadonlyMap<string, string>,
  secondaryRoutes: ReadonlyMap<string, string>,
  secondaryLabel: string
): void {
  for (const [workerId, adapterRecordId] of secondaryRoutes) {
    const primary = primaryRoutes.get(workerId);
    if (primary !== undefined && primary !== adapterRecordId) {
      throw new Error(`Conflicting worker adapter route for ${workerId}: ${primary} and ${secondaryLabel} adapter ${adapterRecordId}`);
    }
  }
}

export function delegatedWorkMergeWorkerRouteMetadata(
  learnedMetadata: ReadonlyMap<string, JsonObject> | undefined,
  directMetadata: ReadonlyMap<string, JsonObject>,
  directRoutes: ReadonlyMap<string, string>
): Map<string, JsonObject> {
  const merged = new Map<string, JsonObject>();
  for (const [workerId, metadata] of learnedMetadata ?? []) {
    if (!directRoutes.has(workerId)) {
      merged.set(workerId, metadata);
    }
  }
  for (const [workerId, metadata] of directMetadata) {
    merged.set(workerId, metadata);
  }
  return merged;
}

export function delegatedWorkLearnedDispatchPolicyApplication(
  policy: DelegatedWorkDispatchLearnedPolicy,
  workerIds: readonly string[],
  explicitRoutes: ReadonlyMap<string, string>
): JsonObject {
  const appliedWorkerAdapterRoutes: Record<string, string> = {};
  const ignoredWorkerAdapterRoutes: Record<string, string> = {};
  const overriddenWorkerAdapterRoutes: Record<string, string> = {};
  const appliedWorkerRuntimeAdmissions: JsonObject[] = [];
  const ignoredWorkerRuntimeAdmissions: JsonObject[] = [];
  const overriddenWorkerRuntimeAdmissions: JsonObject[] = [];
  for (const [workerId, adapterRecordId] of policy.workerAdapterRoutes) {
    if (!workerIds.includes(workerId)) {
      ignoredWorkerAdapterRoutes[workerId] = adapterRecordId;
      continue;
    }
    if (explicitRoutes.has(workerId)) {
      overriddenWorkerAdapterRoutes[workerId] = adapterRecordId;
      continue;
    }
    appliedWorkerAdapterRoutes[workerId] = adapterRecordId;
  }
  for (const admission of policy.workerRuntimeAdmissions) {
    const workerId = dispatchString(admission.workerId);
    if (workerId === undefined) {
      continue;
    }
    if (!workerIds.includes(workerId)) {
      ignoredWorkerRuntimeAdmissions.push(admission);
      continue;
    }
    if (explicitRoutes.has(workerId)) {
      overriddenWorkerRuntimeAdmissions.push(admission);
      continue;
    }
    appliedWorkerRuntimeAdmissions.push(admission);
  }
  return cleanJsonObject({
    source: policy.source,
    sourceRecordId: policy.sourceRecordId,
    profileId: policy.profileId,
    profileRecordId: policy.profileRecordId,
    memoryRecordId: policy.memoryRecordId,
    sourceDispatchRunRecordIds: policy.sourceDispatchRunRecordIds,
    sourceSupervisorPoolRecordIds: policy.sourceSupervisorPoolRecordIds,
    workerExecutionMode: policy.workerExecutionMode,
    workerConcurrency: policy.workerConcurrency,
    workerMaxRetries: policy.workerMaxRetries,
    appliedWorkerAdapterRoutes,
    ignoredWorkerAdapterRoutes,
    overriddenWorkerAdapterRoutes,
    ...(appliedWorkerRuntimeAdmissions.length > 0 ? { appliedWorkerRuntimeAdmissions } : {}),
    ...(ignoredWorkerRuntimeAdmissions.length > 0 ? { ignoredWorkerRuntimeAdmissions } : {}),
    ...(overriddenWorkerRuntimeAdmissions.length > 0 ? { overriddenWorkerRuntimeAdmissions } : {})
  });
}

export function delegatedWorkDispatchPlanApplyWorkerAdapterRoutes(
  deliveryInputs: DispatchPlanMailboxInputs["deliveries"],
  workerAdapterRoutes: ReadonlyMap<string, string>,
  explicitRoutes: ReadonlyMap<string, string>,
  learnedPolicyApplication: JsonObject | undefined,
  routeMetadata: ReadonlyMap<string, JsonObject> = new Map()
): DispatchPlanMailboxInputs["deliveries"] {
  if (workerAdapterRoutes.size === 0) {
    return deliveryInputs;
  }
  return deliveryInputs.map((deliveryInput) => {
    const workerId = delegatedWorkMailboxDeliveryInputWorkerId(deliveryInput);
    const workerAdapterRecordId = workerId !== undefined ? workerAdapterRoutes.get(workerId) : undefined;
    if (workerId === undefined || workerAdapterRecordId === undefined) {
      return deliveryInput;
    }
    const deliveryJson = deliveryInput as unknown as JsonObject;
    const message = isJsonObject(deliveryJson.message) ? deliveryJson.message : {};
    const messageMetadata = isJsonObject(message.metadata) ? message.metadata : {};
    const deliveryMetadata = isJsonObject(deliveryJson.metadata) ? deliveryJson.metadata : {};
    const existingRoute = dispatchString(messageMetadata.workerAdapterRecordId) ??
      dispatchString(deliveryMetadata.workerAdapterRecordId);
    if (existingRoute !== undefined) {
      return deliveryInput;
    }
    const metadata = routeMetadata.get(workerId);
    const metadataRouteSource = metadata !== undefined ? dispatchString(metadata.workerAdapterRouteSource) : undefined;
    const routeSource = metadataRouteSource ??
      (explicitRoutes.has(workerId) ? "cli" : learnedPolicyApplication !== undefined ? "learned_dispatch_policy" : "dispatch_plan");
    return cleanJsonObject({
      ...deliveryJson,
      message: {
        ...message,
        metadata: {
          ...messageMetadata,
          ...(metadata ?? {}),
          workerAdapterRecordId,
          workerAdapterRouteSource: routeSource,
          ...(routeSource === "learned_dispatch_policy" && learnedPolicyApplication !== undefined ? { learnedDispatchPolicy: learnedPolicyApplication } : {})
        }
      },
      metadata: {
        ...deliveryMetadata,
        ...(metadata ?? {}),
        workerAdapterRecordId,
        workerAdapterRouteSource: routeSource,
        ...(routeSource === "learned_dispatch_policy" && learnedPolicyApplication !== undefined ? { learnedDispatchPolicy: learnedPolicyApplication } : {})
      }
    }) as unknown as DispatchPlanMailboxInputs["deliveries"][number];
  });
}

export function delegatedWorkWorkerRuntimeAdmissionSummariesFromDeliveries(
  deliveries: readonly AgentMailboxDelivery[]
): JsonObject[] {
  return delegatedWorkUniqueWorkerRuntimeAdmissionSummaries(deliveries
    .map((delivery) => {
      const messageMetadata = isJsonObject(delivery.message.metadata) ? delivery.message.metadata : {};
      const deliveryMetadata = isJsonObject(delivery.metadata) ? delivery.metadata : {};
      return delegatedWorkWorkerRuntimeAdmissionSummaryFromValue({
        ...deliveryMetadata,
        ...messageMetadata,
        workerId: delivery.message.to.id
      });
    })
    .filter((summary): summary is JsonObject => summary !== undefined));
}

export function delegatedWorkWorkerRuntimeAdmissionSummariesFromMetadata(metadata: JsonObject | undefined): JsonObject[] {
  if (!isJsonObject(metadata)) {
    return [];
  }
  return delegatedWorkUniqueWorkerRuntimeAdmissionSummaries([
    ...delegatedWorkWorkerRuntimeAdmissionArrayFromValue(metadata.workerRuntimeAdmissions),
    ...delegatedWorkWorkerRuntimeAdmissionArrayFromValue(metadata.appliedWorkerRuntimeAdmissions)
  ]);
}

export function delegatedWorkWorkerRuntimeAdmissionSummariesFromRecordMetadata(
  records: readonly OmegaDelegatedWorkArtifactRecord[]
): {
  readonly admissions: readonly JsonObject[];
  readonly conflicts: readonly JsonObject[];
} {
  const byWorker = new Map<string, JsonObject>();
  const conflicts: JsonObject[] = [];
  for (const record of records) {
    const metadata = isJsonObject(record.artifact.metadata) ? record.artifact.metadata : {};
    for (const admission of delegatedWorkWorkerRuntimeAdmissionSummariesFromMetadata(metadata)) {
      const workerId = dispatchString(admission.workerId);
      if (workerId === undefined) {
        continue;
      }
      const current = byWorker.get(workerId);
      if (current !== undefined && !delegatedWorkWorkerRuntimeAdmissionSummariesMatch(current, admission)) {
        conflicts.push(cleanJsonObject({
          workerId,
          firstAdmissionRecordId: current.admissionRecordId,
          conflictingAdmissionRecordId: admission.admissionRecordId,
          firstAdapterRecordId: current.adapterRecordId,
          conflictingAdapterRecordId: admission.adapterRecordId,
          recordId: record.id
        }));
        continue;
      }
      byWorker.set(workerId, admission);
    }
  }
  return {
    admissions: [...byWorker.values()],
    conflicts
  };
}

export function delegatedWorkWorkerRuntimeAdmissionSummariesFromPoolWorkers(
  records: readonly OmegaDelegatedWorkArtifactRecord[]
): {
  readonly admissions: readonly JsonObject[];
  readonly conflicts: readonly JsonObject[];
} {
  const direct = delegatedWorkWorkerRuntimeAdmissionSummariesFromRecordMetadata(records);
  const byWorker = new Map<string, JsonObject>(direct.admissions.map((admission) => [dispatchString(admission.workerId)!, admission]));
  const conflicts = [...direct.conflicts];
  for (const record of records) {
    if (!isOmegaDelegatedWorkerSupervisorPoolReceipt(record.artifact)) {
      continue;
    }
    for (const worker of record.artifact.workers) {
      const summary = delegatedWorkWorkerRuntimeAdmissionSummaryFromValue({
        ...(isJsonObject(worker.metadata) ? worker.metadata : {}),
        workerId: worker.workerId,
        adapterId: worker.adapterId,
        adapterRecordId: worker.adapterRecordId,
        runtimeKind: worker.runtimeKind,
        roles: worker.roles,
        capabilityRefs: worker.capabilityRefs
      });
      if (summary === undefined) {
        continue;
      }
      const workerId = dispatchString(summary.workerId);
      if (workerId === undefined) {
        continue;
      }
      const current = byWorker.get(workerId);
      if (current !== undefined && !delegatedWorkWorkerRuntimeAdmissionSummariesMatch(current, summary)) {
        conflicts.push(cleanJsonObject({
          workerId,
          firstAdmissionRecordId: current.admissionRecordId,
          conflictingAdmissionRecordId: summary.admissionRecordId,
          firstAdapterRecordId: current.adapterRecordId,
          conflictingAdapterRecordId: summary.adapterRecordId,
          recordId: record.id
        }));
        continue;
      }
      byWorker.set(workerId, summary);
    }
  }
  return {
    admissions: [...byWorker.values()],
    conflicts
  };
}

export function delegatedWorkWorkerRuntimeAdmissionMetadataByWorker(admissions: readonly JsonObject[]): Map<string, JsonObject> {
  return delegatedWorkWorkerRuntimeAdmissionRouteMetadataFromSummaries(admissions);
}

export function delegatedWorkWorkerRuntimeAdmissionRouteMetadataFromSummaries(admissions: readonly JsonObject[]): Map<string, JsonObject> {
  const metadata = new Map<string, JsonObject>();
  for (const admission of admissions) {
    const workerId = dispatchString(admission.workerId);
    if (workerId === undefined) {
      continue;
    }
    metadata.set(workerId, cleanJsonObject({
      workerAdapterId: admission.adapterId,
      workerRuntimeAdmissionRecordId: admission.admissionRecordId,
      workerRuntimeAdmissionId: admission.admissionId,
      workerRuntimeId: admission.runtimeId,
      workerRuntimeEvalId: admission.evalId,
      workerRuntimeEvalScore: admission.evalScore,
      workerRuntimeAdmissionStatus: admission.status,
      workerRuntimeAdmissionSelection: admission.selection,
      workerRuntimeAdmissionReady: admission.ready,
      workerRuntimeControlReady: admission.controlReady,
      workerRuntimeControlAnswers: admission.controlAnswers,
      workerRuntimeQuestionEvents: admission.questionEvents,
      workerRuntimeAnsweredQuestionRate: admission.answeredQuestionRate,
      runtimeKind: admission.runtimeKind,
      roles: admission.roles,
      capabilityRefs: admission.capabilityRefs
    }));
  }
  return metadata;
}

export function delegatedWorkMailboxDeliveryInputWorkerId(
  deliveryInput: DispatchPlanMailboxInputs["deliveries"][number]
): string | undefined {
  const deliveryJson = deliveryInput as unknown as JsonObject;
  const message = isJsonObject(deliveryJson.message) ? deliveryJson.message : {};
  const to = isJsonObject(message.to) ? message.to : {};
  return dispatchString(to.id);
}

export function delegatedWorkDispatchPolicyRoutesFromMetadata(metadata: JsonObject | undefined): Map<string, string> {
  const routes = new Map<string, string>();
  const rawRoutes = isJsonObject(metadata?.workerAdapterRoutes) ? metadata.workerAdapterRoutes : undefined;
  if (rawRoutes === undefined) {
    return routes;
  }
  for (const [workerId, adapterRecordId] of Object.entries(rawRoutes)) {
    if (typeof adapterRecordId === "string" && workerId.trim() !== "" && adapterRecordId.trim() !== "") {
      routes.set(workerId.trim(), adapterRecordId.trim());
    }
  }
  return routes;
}

export function delegatedWorkDispatchPolicyExecutionMode(value: JsonValue | undefined): "parallel" | "sequential" | undefined {
  return value === "parallel" || value === "sequential" ? value : undefined;
}

export function delegatedWorkDispatchPolicyConcurrency(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

export function delegatedWorkDispatchPolicyRetryLimit(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function delegatedWorkWorkerRuntimeAdmissionArrayFromValue(value: unknown): JsonObject[] {
  return Array.isArray(value)
    ? value
        .map(delegatedWorkWorkerRuntimeAdmissionSummaryFromValue)
        .filter((summary): summary is JsonObject => summary !== undefined)
    : [];
}

function delegatedWorkWorkerRuntimeAdmissionSummaryFromValue(value: unknown): JsonObject | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  const workerId = dispatchString(value.workerId);
  const admissionRecordId = dispatchString(value.admissionRecordId ?? value.workerRuntimeAdmissionRecordId);
  if (workerId === undefined || admissionRecordId === undefined) {
    return undefined;
  }
  return cleanJsonObject({
    workerId,
    admissionRecordId,
    admissionId: dispatchString(value.admissionId ?? value.workerRuntimeAdmissionId),
    runtimeId: dispatchString(value.runtimeId ?? value.workerRuntimeId),
    evalId: dispatchString(value.evalId ?? value.workerRuntimeEvalId),
    evalScore: typeof (value.evalScore ?? value.workerRuntimeEvalScore) === "number" ? value.evalScore ?? value.workerRuntimeEvalScore : undefined,
    status: dispatchString(value.status ?? value.workerRuntimeAdmissionStatus),
    selection: dispatchString(value.selection ?? value.workerRuntimeAdmissionSelection),
    ready: typeof (value.ready ?? value.workerRuntimeAdmissionReady) === "boolean" ? value.ready ?? value.workerRuntimeAdmissionReady : undefined,
    controlReady: typeof (value.controlReady ?? value.workerRuntimeControlReady) === "boolean" ? value.controlReady ?? value.workerRuntimeControlReady : undefined,
    controlAnswers: typeof (value.controlAnswers ?? value.workerRuntimeControlAnswers) === "number" ? value.controlAnswers ?? value.workerRuntimeControlAnswers : undefined,
    questionEvents: typeof (value.questionEvents ?? value.workerRuntimeQuestionEvents) === "number" ? value.questionEvents ?? value.workerRuntimeQuestionEvents : undefined,
    answeredQuestionRate: typeof (value.answeredQuestionRate ?? value.workerRuntimeAnsweredQuestionRate) === "number"
      ? value.answeredQuestionRate ?? value.workerRuntimeAnsweredQuestionRate
      : undefined,
    adapterId: dispatchString(value.adapterId ?? value.workerAdapterId),
    adapterRecordId: dispatchString(value.adapterRecordId ?? value.workerAdapterRecordId),
    runtimeKind: dispatchString(value.runtimeKind),
    roles: dispatchStringList(value.roles),
    capabilityRefs: dispatchStringList(value.capabilityRefs)
  });
}

function delegatedWorkUniqueWorkerRuntimeAdmissionSummaries(admissions: readonly JsonObject[]): JsonObject[] {
  const byKey = new Map<string, JsonObject>();
  for (const admission of admissions) {
    const workerId = dispatchString(admission.workerId);
    const admissionRecordId = dispatchString(admission.admissionRecordId);
    if (workerId === undefined || admissionRecordId === undefined) {
      continue;
    }
    byKey.set(`${workerId}\n${admissionRecordId}`, admission);
  }
  return [...byKey.values()];
}

function delegatedWorkWorkerRuntimeAdmissionSummariesMatch(left: JsonObject, right: JsonObject): boolean {
  return dispatchString(left.admissionRecordId) === dispatchString(right.admissionRecordId)
    && dispatchString(left.adapterRecordId) === dispatchString(right.adapterRecordId);
}

function dispatchString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function dispatchStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim());
  }
  if (typeof value === "string" && value.trim() !== "") {
    return value.split(",").map((entry) => entry.trim()).filter(Boolean);
  }
  return [];
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
