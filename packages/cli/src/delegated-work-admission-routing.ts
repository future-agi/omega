import {
  FileOmegaDelegatedWorkerAdapterStore,
  FileOmegaWorkerRuntimeAdmissionStore,
  type DelegatedWorkerAdapterCapability,
  type DelegatedWorkerAdapterRole,
  type JsonObject,
  type OmegaDelegatedWorkerAdapterRecord,
  type OmegaWorkerRuntimeAdmissionRecord,
  type OmegaWorkerRuntimeAdmissionRecordFilter
} from "@omega/core";
import type { DelegatedWorkWorkerPoolWorkerConfig } from "./delegated-work-worker-pool-command.js";
import type {
  DelegatedWorkWorkerRuntimeAdmissionRouteResolution,
  DelegatedWorkWorkerRuntimeAdmissionRouteResolutionOptions
} from "./delegated-work-routing-policy.js";

interface DelegatedWorkAdmissionRoutingServerAuth {
  readonly enabled: boolean;
  readonly headers: Record<string, string>;
}

export interface DelegatedWorkAdmissionRoutingDeps {
  readonly valueAfter: (args: string[], flag: string) => string | undefined;
  readonly valuesAfter: (args: string[], flag: string) => string[];
  readonly optionalInt: (args: string[], flag: string) => number | undefined;
  readonly optionalFloat: (args: string[], flag: string) => number | undefined;
  readonly hasFlag: (args: string[], flag: string) => boolean;
  readonly cleanCliJson: (value: Record<string, unknown>) => JsonObject;
  readonly uniqueCliStrings: (values: readonly string[]) => string[];
  readonly getRemoteWorkerRuntimeAdmissionRecord: (
    serverUrl: string,
    auth: DelegatedWorkAdmissionRoutingServerAuth,
    recordId: string
  ) => Promise<OmegaWorkerRuntimeAdmissionRecord | undefined>;
  readonly listRemoteWorkerRuntimeAdmissionRecords: (
    serverUrl: string,
    auth: DelegatedWorkAdmissionRoutingServerAuth,
    filter: OmegaWorkerRuntimeAdmissionRecordFilter
  ) => Promise<OmegaWorkerRuntimeAdmissionRecord[]>;
}

export async function resolveDelegatedWorkWorkerRuntimeAdmissionRoutes(
  args: string[],
  config: JsonObject | undefined,
  workerIds: readonly string[],
  deps: DelegatedWorkAdmissionRoutingDeps,
  remote?: {
    readonly serverUrl: string;
    readonly auth: DelegatedWorkAdmissionRoutingServerAuth;
  },
  options: DelegatedWorkWorkerRuntimeAdmissionRouteResolutionOptions = {}
): Promise<DelegatedWorkWorkerRuntimeAdmissionRouteResolution> {
  const explicitAdmissionRoutes = delegatedWorkWorkerRuntimeAdmissionRoutesFromArgs(args, deps);
  const autoAdmissionRoutes = await delegatedWorkWorkerRuntimeAdmissionAutoRoutes(
    args,
    config,
    workerIds,
    explicitAdmissionRoutes,
    deps,
    remote,
    options
  );
  if (explicitAdmissionRoutes.size === 0 && autoAdmissionRoutes.size === 0) {
    return {
      workerAdapterRoutes: new Map(),
      workerRouteMetadata: new Map(),
      workerRuntimeAdmissions: []
    };
  }
  const unknownWorkers = [...explicitAdmissionRoutes.keys()].filter((workerId) => !workerIds.includes(workerId));
  if (unknownWorkers.length > 0) {
    throw new Error(`Worker runtime admission route targets missing from dispatch plan: ${unknownWorkers.join(", ")}`);
  }
  const admissionRoutes = new Map<string, string>([
    ...[...autoAdmissionRoutes.entries()].map(([workerId, admissionRecord]) => [workerId, admissionRecord.id] as const),
    ...explicitAdmissionRoutes.entries()
  ]);
  const admissionStorePath = delegatedWorkWorkerRuntimeAdmissionStorePath(args, config, deps);
  const adapterStorePath = delegatedWorkWorkerPoolAdapterStorePath(args, config, true, deps)!;
  const admissionStore = remote === undefined ? new FileOmegaWorkerRuntimeAdmissionStore(admissionStorePath) : undefined;
  const adapterStore = new FileOmegaDelegatedWorkerAdapterStore(adapterStorePath);
  const workerAdapterRoutes = new Map<string, string>();
  const workerRouteMetadata = new Map<string, JsonObject>();
  const workerRuntimeAdmissions: JsonObject[] = [];
  for (const [workerId, admissionRecordId] of admissionRoutes) {
    const autoAdmissionRecord = autoAdmissionRoutes.get(workerId);
    const admissionRecord = autoAdmissionRecord !== undefined
      ? autoAdmissionRecord
      : remote !== undefined
      ? await deps.getRemoteWorkerRuntimeAdmissionRecord(remote.serverUrl, remote.auth, admissionRecordId)
      : await admissionStore!.get(admissionRecordId);
    if (admissionRecord === undefined) {
      throw new Error(`Worker runtime admission record not found for ${workerId}: ${admissionRecordId}`);
    }
    if (!admissionRecord.ready && !deps.hasFlag(args, "--allow-not-ready-worker-runtime-admission")) {
      throw new Error(`Worker runtime admission record is not ready for ${workerId}: ${admissionRecordId} (${admissionRecord.status})`);
    }
    const adapterRecord = await saveDelegatedWorkWorkerRuntimeAdmissionAdapter(
      adapterStore,
      admissionRecord,
      { workerId, workerRuntimeAdmissionSelection: autoAdmissionRecord !== undefined ? "auto" : "explicit" },
      args,
      deps,
      remote !== undefined ? { source: "server", serverUrl: remote.serverUrl } : { source: "file", storePath: admissionStorePath }
    );
    workerAdapterRoutes.set(workerId, adapterRecord.id);
    const routeMetadata = deps.cleanCliJson({
      workerAdapterRouteSource: "worker_runtime_admission",
      workerRuntimeAdmissionSelection: autoAdmissionRecord !== undefined ? "auto" : "explicit",
      workerAdapterId: adapterRecord.adapterId,
      workerRuntimeAdmissionRecordId: admissionRecord.id,
      workerRuntimeAdmissionId: admissionRecord.admissionId,
      workerRuntimeId: admissionRecord.runtimeId,
      workerRuntimeEvalId: admissionRecord.evalId,
      workerRuntimeEvalScore: admissionRecord.evalScore,
      workerRuntimeAdmissionStatus: admissionRecord.status,
      workerRuntimeAdmissionReady: admissionRecord.ready,
      workerRuntimeControlReady: admissionRecord.summary.controlReady,
      workerRuntimeControlAnswers: admissionRecord.summary.controlAnswers,
      workerRuntimeQuestionEvents: admissionRecord.summary.questionEvents,
      workerRuntimeAnsweredQuestionRate: admissionRecord.summary.answeredQuestionRate,
      workerRuntimeAdmissionSource: remote !== undefined ? "server" : "file",
      ...(remote !== undefined ? { workerRuntimeAdmissionServerUrl: remote.serverUrl } : { workerRuntimeAdmissionStorePath: admissionStorePath }),
      workerRuntimeAdapterStorePath: adapterStorePath,
      runtimeKind: adapterRecord.runtimeKind,
      roles: adapterRecord.roles,
      capabilityRefs: adapterRecord.capabilityRefs
    });
    workerRouteMetadata.set(workerId, routeMetadata);
    workerRuntimeAdmissions.push(deps.cleanCliJson({
      workerId,
      selection: autoAdmissionRecord !== undefined ? "auto" : "explicit",
      admissionRecordId: admissionRecord.id,
      admissionId: admissionRecord.admissionId,
      runtimeId: admissionRecord.runtimeId,
      evalId: admissionRecord.evalId,
      evalScore: admissionRecord.evalScore,
      status: admissionRecord.status,
      ready: admissionRecord.ready,
      controlReady: admissionRecord.summary.controlReady,
      controlAnswers: admissionRecord.summary.controlAnswers,
      questionEvents: admissionRecord.summary.questionEvents,
      answeredQuestionRate: admissionRecord.summary.answeredQuestionRate,
      adapterId: adapterRecord.adapterId,
      adapterRecordId: adapterRecord.id,
      roles: adapterRecord.roles,
      capabilityRefs: adapterRecord.capabilityRefs
    }));
  }
  return {
    workerAdapterRoutes,
    workerRouteMetadata,
    workerRuntimeAdmissions
  };
}

export async function resolveDelegatedWorkWorkerPoolRuntimeAdmissions(
  args: string[],
  config: JsonObject | undefined,
  workers: DelegatedWorkWorkerPoolWorkerConfig[],
  deps: DelegatedWorkAdmissionRoutingDeps,
  remote?: {
    readonly serverUrl: string;
    readonly auth: DelegatedWorkAdmissionRoutingServerAuth;
  }
): Promise<DelegatedWorkWorkerPoolWorkerConfig[]> {
  const routes = delegatedWorkWorkerRuntimeAdmissionRoutesFromArgs(args, deps);
  const skipAutoWorkerIds = new Set(workers
    .filter((worker) => worker.adapterRecordId !== undefined || worker.adapterId !== undefined)
    .map((worker) => worker.workerId));
  const autoRoutes = await delegatedWorkWorkerRuntimeAdmissionAutoRoutes(
    args,
    config,
    workers.map((worker) => worker.workerId),
    routes,
    deps,
    remote,
    { skipAutoWorkerIds }
  );
  const hasAdmissionRoute = workers.some((worker) =>
    worker.workerRuntimeAdmissionRecordId !== undefined || routes.has(worker.workerId) || autoRoutes.has(worker.workerId)
  );
  if (!hasAdmissionRoute) {
    return workers;
  }
  const admissionStorePath = delegatedWorkWorkerRuntimeAdmissionStorePath(args, config, deps);
  const adapterStorePath = delegatedWorkWorkerPoolAdapterStorePath(args, config, true, deps)!;
  const admissionStore = remote === undefined ? new FileOmegaWorkerRuntimeAdmissionStore(admissionStorePath) : undefined;
  const adapterStore = new FileOmegaDelegatedWorkerAdapterStore(adapterStorePath);
  return Promise.all(workers.map(async (worker) => {
    const autoAdmissionRecord = autoRoutes.get(worker.workerId);
    const admissionRecordId = routes.get(worker.workerId) ?? worker.workerRuntimeAdmissionRecordId ?? autoAdmissionRecord?.id;
    if (admissionRecordId === undefined) {
      return worker;
    }
    const admissionRecord = autoAdmissionRecord !== undefined
      ? autoAdmissionRecord
      : remote !== undefined
      ? await deps.getRemoteWorkerRuntimeAdmissionRecord(remote.serverUrl, remote.auth, admissionRecordId)
      : await admissionStore!.get(admissionRecordId);
    if (admissionRecord === undefined) {
      throw new Error(`Worker runtime admission record not found for ${worker.workerId}: ${admissionRecordId}`);
    }
    if (!admissionRecord.ready && !deps.hasFlag(args, "--allow-not-ready-worker-runtime-admission")) {
      throw new Error(`Worker runtime admission record is not ready for ${worker.workerId}: ${admissionRecordId} (${admissionRecord.status})`);
    }
    const adapterRecord = await saveDelegatedWorkWorkerRuntimeAdmissionAdapter(
      adapterStore,
      admissionRecord,
      {
        ...worker,
        workerRuntimeAdmissionSelection: autoAdmissionRecord !== undefined ? "auto" : "explicit"
      },
      args,
      deps,
      remote !== undefined ? { source: "server", serverUrl: remote.serverUrl } : { source: "file", storePath: admissionStorePath }
    );
    const existingRoute = worker.adapterRecordId ?? worker.adapterId;
    if (existingRoute !== undefined && existingRoute !== adapterRecord.id) {
      throw new Error(
        `Conflicting worker adapter route for ${worker.workerId}: ${existingRoute} and admitted runtime adapter ${adapterRecord.id}`
      );
    }
    return deps.cleanCliJson({
      ...worker,
      adapterId: adapterRecord.adapterId,
      adapterRecordId: adapterRecord.id,
      adapterStorePath,
      workerRuntimeAdmissionRecordId: admissionRecord.id,
      workerRuntimeAdmissionId: admissionRecord.admissionId,
      workerRuntimeId: admissionRecord.runtimeId,
      workerRuntimeEvalId: admissionRecord.evalId,
      workerRuntimeEvalScore: admissionRecord.evalScore,
      workerRuntimeAdmissionStatus: admissionRecord.status,
      workerRuntimeControlReady: admissionRecord.summary.controlReady,
      workerRuntimeControlAnswers: admissionRecord.summary.controlAnswers,
      workerRuntimeQuestionEvents: admissionRecord.summary.questionEvents,
      workerRuntimeAnsweredQuestionRate: admissionRecord.summary.answeredQuestionRate,
      workerRuntimeAdmissionSelection: autoAdmissionRecord !== undefined ? "auto" : "explicit",
      workerRuntimeAdmissionSource: remote !== undefined ? "server" : "file",
      ...(remote !== undefined ? { workerRuntimeAdmissionServerUrl: remote.serverUrl } : { workerRuntimeAdmissionStorePath: admissionStorePath }),
      runtimeKind: adapterRecord.runtimeKind,
      roles: adapterRecord.roles,
      capabilityRefs: adapterRecord.capabilityRefs
    }) as unknown as DelegatedWorkWorkerPoolWorkerConfig;
  }));
}

export function delegatedWorkWorkerPoolRuntimeAdmissionSummaries(
  workers: readonly DelegatedWorkWorkerPoolWorkerConfig[],
  cleanCliJson: (value: Record<string, unknown>) => JsonObject
): JsonObject[] {
  return workers
    .filter((worker) => worker.workerRuntimeAdmissionRecordId !== undefined)
    .map((worker) => cleanCliJson({
      workerId: worker.workerId,
      admissionRecordId: worker.workerRuntimeAdmissionRecordId,
      admissionId: worker.workerRuntimeAdmissionId,
      runtimeId: worker.workerRuntimeId,
      evalId: worker.workerRuntimeEvalId,
      evalScore: worker.workerRuntimeEvalScore,
      status: worker.workerRuntimeAdmissionStatus,
      selection: worker.workerRuntimeAdmissionSelection,
      controlReady: worker.workerRuntimeControlReady,
      controlAnswers: worker.workerRuntimeControlAnswers,
      questionEvents: worker.workerRuntimeQuestionEvents,
      answeredQuestionRate: worker.workerRuntimeAnsweredQuestionRate,
      adapterId: worker.adapterId,
      adapterRecordId: worker.adapterRecordId,
      roles: worker.roles,
      capabilityRefs: worker.capabilityRefs
    }));
}

export function delegatedWorkWorkerPoolAdapterStorePath(
  args: string[],
  config: JsonObject | undefined,
  withDefault: boolean,
  deps: Pick<DelegatedWorkAdmissionRoutingDeps, "valueAfter">
): string | undefined {
  return deps.valueAfter(args, "--adapter-store") ??
    deps.valueAfter(args, "--worker-adapter-store") ??
    delegatedWorkWorkerPoolString(config, "adapterStore", "workerAdapterStore") ??
    (withDefault ? ".omega/delegated-worker-adapters.json" : undefined);
}

export function delegatedWorkWorkerRuntimeAdmissionStorePath(
  args: string[],
  config: JsonObject | undefined,
  deps: Pick<DelegatedWorkAdmissionRoutingDeps, "valueAfter">
): string {
  return deps.valueAfter(args, "--worker-runtime-admission-store") ??
    deps.valueAfter(args, "--runtime-admission-store") ??
    deps.valueAfter(args, "--admission-store") ??
    delegatedWorkWorkerPoolString(config, "workerRuntimeAdmissionStore", "runtimeAdmissionStore", "admissionStore") ??
    ".omega/worker-runtime-admissions.json";
}

export function delegatedWorkWorkerPoolString(value: JsonObject | undefined, key: string, ...aliases: string[]): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  for (const name of [key, ...aliases]) {
    const item = value[name];
    if (typeof item === "string" && item.trim() !== "") {
      return item.trim();
    }
  }
  return undefined;
}

export function delegatedWorkWorkerPoolStringList(value: JsonObject | undefined, key: string, ...aliases: string[]): string[] {
  if (value === undefined) {
    return [];
  }
  for (const name of [key, ...aliases]) {
    const item = value[name];
    if (Array.isArray(item)) {
      return item.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim());
    }
  }
  return [];
}

export function delegatedWorkWorkerPoolInteger(value: JsonObject | undefined, key: string, ...aliases: string[]): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  for (const name of [key, ...aliases]) {
    const item = value[name];
    if (typeof item === "number" && Number.isFinite(item)) {
      return Math.max(0, Math.floor(item));
    }
  }
  return undefined;
}

export function delegatedWorkWorkerPoolNumber(value: JsonObject | undefined, key: string, ...aliases: string[]): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  for (const name of [key, ...aliases]) {
    const item = value[name];
    if (typeof item === "number" && Number.isFinite(item)) {
      return item;
    }
  }
  return undefined;
}

export function delegatedWorkWorkerPoolBoolean(value: JsonObject | undefined, key: string, ...aliases: string[]): boolean {
  if (value === undefined) {
    return false;
  }
  for (const name of [key, ...aliases]) {
    if (value[name] === true) {
      return true;
    }
  }
  return false;
}

async function delegatedWorkWorkerRuntimeAdmissionAutoRoutes(
  args: string[],
  config: JsonObject | undefined,
  workerIds: readonly string[],
  explicitAdmissionRoutes: ReadonlyMap<string, string>,
  deps: DelegatedWorkAdmissionRoutingDeps,
  remote: {
    readonly serverUrl: string;
    readonly auth: DelegatedWorkAdmissionRoutingServerAuth;
  } | undefined,
  options: DelegatedWorkWorkerRuntimeAdmissionRouteResolutionOptions
): Promise<ReadonlyMap<string, OmegaWorkerRuntimeAdmissionRecord>> {
  if (!delegatedWorkWorkerRuntimeAdmissionAutoRequested(args, config, deps)) {
    return new Map();
  }
  const skipAutoWorkerIds = options.skipAutoWorkerIds ?? new Set<string>();
  const admissionStorePath = delegatedWorkWorkerRuntimeAdmissionStorePath(args, config, deps);
  const admissionStore = remote === undefined ? new FileOmegaWorkerRuntimeAdmissionStore(admissionStorePath) : undefined;
  const selected = new Map<string, OmegaWorkerRuntimeAdmissionRecord>();
  for (const workerId of workerIds) {
    if (explicitAdmissionRoutes.has(workerId) || skipAutoWorkerIds.has(workerId)) {
      continue;
    }
    const filter = delegatedWorkWorkerRuntimeAdmissionAutoFilter(args, config, workerId, deps);
    const records = remote !== undefined
      ? await deps.listRemoteWorkerRuntimeAdmissionRecords(remote.serverUrl, remote.auth, filter)
      : await admissionStore!.list(filter);
    const candidates = delegatedWorkRankWorkerRuntimeAdmissionCandidates(
      records,
      delegatedWorkWorkerRuntimeAdmissionAutoMinScore(args, config, deps)
    );
    if (candidates.length === 0) {
      throw new Error(
        `No eligible worker runtime admission found for ${workerId}. Auto-selection requires a ready, control-ready admission by default; use an explicit --worker-runtime-admission route for batch-only workers.`
      );
    }
    selected.set(workerId, candidates[0]!);
  }
  return selected;
}

function delegatedWorkWorkerRuntimeAdmissionAutoRequested(
  args: string[],
  config: JsonObject | undefined,
  deps: Pick<DelegatedWorkAdmissionRoutingDeps, "hasFlag">
): boolean {
  return deps.hasFlag(args, "--worker-runtime-admission-auto") ||
    deps.hasFlag(args, "--auto-worker-runtime-admission") ||
    deps.hasFlag(args, "--worker-admission-auto") ||
    deps.hasFlag(args, "--auto-worker-admission") ||
    delegatedWorkWorkerPoolBoolean(
      config,
      "workerRuntimeAdmissionAuto",
      "autoWorkerRuntimeAdmission",
      "workerAdmissionAuto",
      "autoWorkerAdmission"
    );
}

function delegatedWorkWorkerRuntimeAdmissionAutoFilter(
  args: string[],
  config: JsonObject | undefined,
  workerId: string,
  deps: DelegatedWorkAdmissionRoutingDeps
): OmegaWorkerRuntimeAdmissionRecordFilter {
  const roles = delegatedWorkWorkerRuntimeAdmissionAutoRoles(args, config, workerId, deps);
  const capabilities = delegatedWorkWorkerRuntimeAdmissionAutoCapabilities(args, config, workerId, deps);
  const tags = [
    ...deps.valuesAfter(args, "--worker-runtime-admission-tag"),
    ...delegatedWorkWorkerPoolStringList(config, "workerRuntimeAdmissionTags", "runtimeAdmissionTags", "admissionTags")
  ];
  const source = deps.valueAfter(args, "--worker-runtime-admission-source") ??
    delegatedWorkWorkerPoolString(config, "workerRuntimeAdmissionSource", "runtimeAdmissionSource", "admissionSource");
  const requireReady = !deps.hasFlag(args, "--allow-not-ready-worker-runtime-admission");
  const requireControlReady = !deps.hasFlag(args, "--allow-control-unproven-worker-runtime-admission") &&
    !deps.hasFlag(args, "--allow-control-unproven-worker-runtime-admission-auto") &&
    !delegatedWorkWorkerPoolBoolean(config, "allowControlUnprovenWorkerRuntimeAdmission", "allowControlUnprovenAdmission");
  const minControlAnswers = deps.optionalInt(args, "--worker-runtime-admission-min-control-answers") ??
    delegatedWorkWorkerPoolInteger(config, "workerRuntimeAdmissionMinControlAnswers", "runtimeAdmissionMinControlAnswers") ??
    (requireControlReady ? 1 : undefined);
  return deps.cleanCliJson({
    ...(requireReady ? { ready: true } : {}),
    ...(requireControlReady ? { controlReady: true } : {}),
    ...(minControlAnswers !== undefined ? { minControlAnswers } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(roles.length > 0 ? { roles: roles as DelegatedWorkerAdapterRole[] } : {}),
    ...(capabilities.length > 0 ? { capabilities: capabilities as DelegatedWorkerAdapterCapability[] } : {}),
    ...(tags.length > 0 ? { tags } : {})
  }) as unknown as OmegaWorkerRuntimeAdmissionRecordFilter;
}

function delegatedWorkWorkerRuntimeAdmissionAutoRoles(
  args: string[],
  config: JsonObject | undefined,
  workerId: string,
  deps: DelegatedWorkAdmissionRoutingDeps
): DelegatedWorkerAdapterRole[] {
  const explicit = [
    ...deps.valuesAfter(args, "--worker-runtime-admission-role"),
    ...delegatedWorkWorkerPoolStringList(config, "workerRuntimeAdmissionRoles", "runtimeAdmissionRoles", "admissionRoles")
  ].filter(delegatedWorkIsDelegatedWorkerAdapterRole);
  if (explicit.length > 0) {
    return deps.uniqueCliStrings(explicit) as DelegatedWorkerAdapterRole[];
  }
  return [delegatedWorkInferWorkerRuntimeAdmissionRole(workerId)];
}

function delegatedWorkWorkerRuntimeAdmissionAutoCapabilities(
  args: string[],
  config: JsonObject | undefined,
  workerId: string,
  deps: DelegatedWorkAdmissionRoutingDeps
): DelegatedWorkerAdapterCapability[] {
  const explicit = [
    ...deps.valuesAfter(args, "--worker-runtime-admission-capability"),
    ...delegatedWorkWorkerPoolStringList(config, "workerRuntimeAdmissionCapabilities", "runtimeAdmissionCapabilities", "admissionCapabilities")
  ].filter(delegatedWorkIsDelegatedWorkerAdapterCapability);
  if (explicit.length > 0) {
    return deps.uniqueCliStrings(explicit) as DelegatedWorkerAdapterCapability[];
  }
  return delegatedWorkInferWorkerRuntimeAdmissionCapabilities(workerId);
}

function delegatedWorkInferWorkerRuntimeAdmissionRole(workerId: string): DelegatedWorkerAdapterRole {
  const lower = workerId.toLowerCase();
  if (lower.includes("review")) return "reviewer";
  if (lower.includes("research")) return "researcher";
  if (lower.includes("integrat") || lower.includes("merge")) return "integrator";
  if (lower.includes("consolidat") || lower.includes("rest")) return "consolidator";
  return "implementer";
}

function delegatedWorkInferWorkerRuntimeAdmissionCapabilities(workerId: string): DelegatedWorkerAdapterCapability[] {
  const lower = workerId.toLowerCase();
  if (lower.includes("review")) return ["code_review"];
  if (lower.includes("research")) return ["research"];
  if (lower.includes("integrat") || lower.includes("merge")) return ["merge_reconciliation"];
  if (lower.includes("consolidat") || lower.includes("rest")) return ["rest_cycle", "memory"];
  if (lower.includes("plan") || lower.includes("architect")) return ["planning"];
  return ["code_edit"];
}

function delegatedWorkWorkerRuntimeAdmissionAutoMinScore(
  args: string[],
  config: JsonObject | undefined,
  deps: DelegatedWorkAdmissionRoutingDeps
): number | undefined {
  const value = deps.optionalFloat(args, "--worker-runtime-admission-min-score") ??
    delegatedWorkWorkerPoolNumber(config, "workerRuntimeAdmissionMinScore", "runtimeAdmissionMinScore", "admissionMinScore");
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}

function delegatedWorkRankWorkerRuntimeAdmissionCandidates(
  records: readonly OmegaWorkerRuntimeAdmissionRecord[],
  minScore: number | undefined
): OmegaWorkerRuntimeAdmissionRecord[] {
  return records
    .filter((record) => minScore === undefined || record.evalScore >= minScore)
    .sort((left, right) => {
      const controlReadyDelta = Number(right.summary.controlReady === true) - Number(left.summary.controlReady === true);
      if (controlReadyDelta !== 0) return controlReadyDelta;
      const scoreDelta = right.evalScore - left.evalScore;
      if (scoreDelta !== 0) return scoreDelta;
      const controlAnswerDelta = delegatedWorkWorkerRuntimeAdmissionSummaryNumber(right, "controlAnswers") -
        delegatedWorkWorkerRuntimeAdmissionSummaryNumber(left, "controlAnswers");
      if (controlAnswerDelta !== 0) return controlAnswerDelta;
      return right.createdAt.localeCompare(left.createdAt);
    });
}

function delegatedWorkWorkerRuntimeAdmissionSummaryNumber(
  record: OmegaWorkerRuntimeAdmissionRecord,
  field: string
): number {
  const value = record.summary[field];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function delegatedWorkIsDelegatedWorkerAdapterRole(value: string): value is DelegatedWorkerAdapterRole {
  return value === "implementer" ||
    value === "reviewer" ||
    value === "integrator" ||
    value === "researcher" ||
    value === "consolidator" ||
    value === "custom";
}

function delegatedWorkIsDelegatedWorkerAdapterCapability(value: string): value is DelegatedWorkerAdapterCapability {
  return value === "code_edit" ||
    value === "code_review" ||
    value === "test_execution" ||
    value === "research" ||
    value === "planning" ||
    value === "merge_reconciliation" ||
    value === "rest_cycle" ||
    value === "shell" ||
    value === "browser" ||
    value === "memory" ||
    value === "custom";
}

function delegatedWorkWorkerRuntimeAdmissionRoutesFromArgs(
  args: string[],
  deps: Pick<DelegatedWorkAdmissionRoutingDeps, "valuesAfter">
): Map<string, string> {
  const routes = new Map<string, string>();
  for (const flag of [
    "--worker-runtime-admission",
    "--worker-runtime-admission-route",
    "--worker-admission",
    "--worker-admission-route"
  ] as const) {
    for (const value of deps.valuesAfter(args, flag)) {
      const route = delegatedWorkWorkerRuntimeAdmissionRouteFromValue(value, flag);
      const existing = routes.get(route.workerId);
      if (existing !== undefined && existing !== route.admissionRecordId) {
        throw new Error(`Conflicting worker runtime admission routes for ${route.workerId}: ${existing} and ${route.admissionRecordId}`);
      }
      routes.set(route.workerId, route.admissionRecordId);
    }
  }
  return routes;
}

function delegatedWorkWorkerRuntimeAdmissionRouteFromValue(
  value: string,
  flag: string
): { readonly workerId: string; readonly admissionRecordId: string } {
  const index = value.indexOf("=");
  if (index <= 0 || index === value.length - 1) {
    throw new Error(`${flag} expects workerId=admissionRecordId.`);
  }
  const workerId = value.slice(0, index).trim();
  const admissionRecordId = value.slice(index + 1).trim();
  if (!workerId || !admissionRecordId) {
    throw new Error(`${flag} expects workerId=admissionRecordId.`);
  }
  return { workerId, admissionRecordId };
}

export async function saveDelegatedWorkWorkerRuntimeAdmissionAdapter(
  store: FileOmegaDelegatedWorkerAdapterStore,
  admissionRecord: OmegaWorkerRuntimeAdmissionRecord,
  worker: Pick<DelegatedWorkWorkerPoolWorkerConfig, "workerId" | "adapterId" | "adapterRecordId" | "workerRuntimeAdmissionSelection">,
  args: string[],
  deps: DelegatedWorkAdmissionRoutingDeps,
  source?: {
    readonly source: "file" | "server";
    readonly storePath?: string;
    readonly serverUrl?: string;
  }
): Promise<OmegaDelegatedWorkerAdapterRecord> {
  const adapterRecordId = worker.adapterRecordId ?? worker.adapterId ?? admissionRecord.adapterId;
  return store.save({
    id: adapterRecordId,
    manifest: admissionRecord.admission.delegatedAdapterManifest,
    source: "worker-runtime-admission",
    tags: deps.uniqueCliStrings([
      "worker-runtime-admission",
      admissionRecord.id,
      admissionRecord.admissionId,
      admissionRecord.runtimeId,
      ...admissionRecord.roles,
      ...admissionRecord.capabilityRefs,
      ...deps.valuesAfter(args, "--tag")
    ]),
    metadata: deps.cleanCliJson({
      workerId: worker.workerId,
      workerRuntimeAdmissionRecordId: admissionRecord.id,
      workerRuntimeAdmissionId: admissionRecord.admissionId,
      workerRuntimeId: admissionRecord.runtimeId,
      workerRuntimeEvalId: admissionRecord.evalId,
      workerRuntimeEvalScore: admissionRecord.evalScore,
      workerRuntimeAdmissionStatus: admissionRecord.status,
      workerRuntimeAdmissionSelection: worker.workerRuntimeAdmissionSelection,
      workerRuntimeControlReady: admissionRecord.summary.controlReady,
      workerRuntimeControlAnswers: admissionRecord.summary.controlAnswers,
      workerRuntimeQuestionEvents: admissionRecord.summary.questionEvents,
      workerRuntimeAnsweredQuestionRate: admissionRecord.summary.answeredQuestionRate,
      workerRuntimeAdmissionSource: source?.source,
      ...(source?.storePath !== undefined ? { workerRuntimeAdmissionStorePath: source.storePath } : {}),
      ...(source?.serverUrl !== undefined ? { workerRuntimeAdmissionServerUrl: source.serverUrl } : {}),
      sourceAdmissionStore: source === undefined || source.source === "file",
      sourceAdmissionServer: source?.source === "server"
    })
  });
}
