import {
  createOmegaDelegatedWorkTeamOptimizationProfile,
  evaluateOmegaDelegatedWorkDispatchRunReceipt,
  evaluateOmegaDelegatedWorkerSupervisorPoolReceipt,
  isOmegaDelegatedWorkDispatchRunEval,
  isOmegaDelegatedWorkerSupervisorPoolEval,
  type JsonObject,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactStore
} from "@omega/core";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";

export type DelegatedWorkTeamOptimizationSourceMode = "dispatch" | "worker_pool" | "mixed";

interface DelegatedWorkServerAuth {
  readonly enabled: boolean;
  readonly headers: Record<string, string>;
}

export interface DelegatedWorkOptimizationCommandDeps {
  readonly normalizeServerUrl: (value: string) => string;
  readonly serverAuthFromArgs: (args: string[]) => DelegatedWorkServerAuth;
  readonly postServerJson: (serverUrl: string, pathname: string, body: JsonObject, auth: DelegatedWorkServerAuth) => Promise<JsonObject>;
  readonly remoteDelegatedWorkArtifactRecordFromResponse: (response: JsonObject, pathname: string) => OmegaDelegatedWorkArtifactRecord;
  readonly printDelegatedWorkRecord: (input: {
    readonly storePath: string;
    readonly record: OmegaDelegatedWorkArtifactRecord;
    readonly json: boolean;
  }) => void;
  readonly printDelegatedWorkRemoteRecord: (input: {
    readonly serverUrl: string;
    readonly record: OmegaDelegatedWorkArtifactRecord;
    readonly json: boolean;
  }) => void;
  readonly dispatchPolicyFromEvalRecords: (
    store: OmegaDelegatedWorkArtifactStore,
    evalRecords: readonly OmegaDelegatedWorkArtifactRecord[],
    evals: readonly ReturnType<typeof evaluateOmegaDelegatedWorkDispatchRunReceipt>[]
  ) => Promise<JsonObject | undefined>;
  readonly supervisorPoolPolicyFromEvalRecords: (
    store: OmegaDelegatedWorkArtifactStore,
    evalRecords: readonly OmegaDelegatedWorkArtifactRecord[],
    evals: readonly ReturnType<typeof evaluateOmegaDelegatedWorkerSupervisorPoolReceipt>[]
  ) => Promise<JsonObject | undefined>;
}

const OPTIMIZE_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--store",
  "--delegated-work-store",
  "--plan-id",
  "--session-id",
  "--status",
  "--source-tag",
  "--limit",
  "--eval-record-id",
  "--worker-pool-eval-record-id",
  "--supervisor-pool-eval-record-id",
  "--profile-id",
  "--profile-record-id",
  "--created-at",
  "--source",
  "--tag"
] as const;

export async function delegatedWorkTeamOptimizeCommand(
  args: string[],
  mode: DelegatedWorkTeamOptimizationSourceMode,
  deps: DelegatedWorkOptimizationCommandDeps
): Promise<number> {
  const remoteServerUrl = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (remoteServerUrl !== undefined) {
    return delegatedWorkTeamOptimizeRemote(args, remoteServerUrl, mode, deps);
  }
  const storePath = delegatedWorkStorePath(args);
  const evalRecordIds = uniqueCliStrings([
    ...valuesAfter(args, "--eval-record-id"),
    ...valuesAfter(args, "--worker-pool-eval-record-id"),
    ...valuesAfter(args, "--supervisor-pool-eval-record-id"),
    ...positionalArgs(args, OPTIMIZE_VALUE_FLAGS)
  ]);
  return withDelegatedWorkArtifactStore(storePath, async (store) => {
    const records = evalRecordIds.length > 0
      ? await Promise.all(evalRecordIds.map(async (recordId) => {
          const record = await store.get(recordId);
          if (record === undefined) {
            throw new Error(`Delegated-work team eval record not found: ${recordId}`);
          }
          return record;
        }))
      : await delegatedWorkTeamOptimizationSourceRecords(store, args, mode);
    const evals = records.map((record) => {
      if (isOmegaDelegatedWorkDispatchRunEval(record.artifact) || isOmegaDelegatedWorkerSupervisorPoolEval(record.artifact)) {
        return record.artifact;
      }
      throw new Error(`Delegated-work record is ${record.kind}, expected dispatch_run_eval or worker_supervisor_pool_eval: ${record.id}`);
    });
    if (evals.length === 0) {
      throw new Error(`No ${delegatedWorkTeamOptimizationModeLabel(mode)} eval records found for team optimization.`);
    }
    const dispatchRunEvals = evals.filter(isOmegaDelegatedWorkDispatchRunEval);
    const workerPoolEvals = evals.filter(isOmegaDelegatedWorkerSupervisorPoolEval);
    const learnedDispatchPolicy = dispatchRunEvals.length > 0
      ? await deps.dispatchPolicyFromEvalRecords(store, records, dispatchRunEvals)
      : undefined;
    const learnedSupervisorPoolPolicy = workerPoolEvals.length > 0
      ? await deps.supervisorPoolPolicyFromEvalRecords(store, records, workerPoolEvals)
      : undefined;
    const surface = delegatedWorkTeamOptimizationSurface(mode);
    const profile = createOmegaDelegatedWorkTeamOptimizationProfile(cleanCliJson({
      ...(valueAfter(args, "--profile-id") !== undefined ? { profileId: valueAfter(args, "--profile-id")! } : {}),
      ...(valueAfter(args, "--created-at") !== undefined ? { createdAt: valueAfter(args, "--created-at")! } : {}),
      ...(valueAfter(args, "--plan-id") !== undefined ? { planId: valueAfter(args, "--plan-id")! } : {}),
      ...(valueAfter(args, "--session-id") !== undefined ? { sessionId: valueAfter(args, "--session-id")! } : {}),
      evals,
      evidenceRefs: records.map((record) => `omega://delegated-work-artifact-records/${record.id}`),
      metadata: {
        source: "omega-cli",
        surface,
        evalRecordIds: records.map((record) => record.id),
        sourceEvalKinds: uniqueCliStrings(evals.map((evaluation) => isOmegaDelegatedWorkerSupervisorPoolEval(evaluation) ? "worker_supervisor_pool_eval" : "dispatch_run_eval")),
        ...(learnedDispatchPolicy !== undefined ? { dispatchPolicy: learnedDispatchPolicy } : {}),
        ...(learnedSupervisorPoolPolicy !== undefined ? { supervisorPoolPolicy: learnedSupervisorPoolPolicy } : {})
      }
    }) as unknown as Parameters<typeof createOmegaDelegatedWorkTeamOptimizationProfile>[0]);
    const profileRecord = await store.save({
      artifact: profile,
      ...(valueAfter(args, "--profile-record-id") !== undefined ? { id: valueAfter(args, "--profile-record-id")! } : {}),
      source: valueAfter(args, "--source") ?? `omega-cli:${surface}`,
      tags: delegatedWorkTeamOptimizationTags(profile, args),
      metadata: {
        evalRecordIds: records.map((record) => record.id),
        sourceEvalKinds: [...profile.sourceEvalKinds],
        ...(learnedDispatchPolicy !== undefined ? { dispatchPolicy: learnedDispatchPolicy } : {}),
        ...(learnedSupervisorPoolPolicy !== undefined ? { supervisorPoolPolicy: learnedSupervisorPoolPolicy } : {}),
        source: "omega-cli",
        surface
      }
    });
    deps.printDelegatedWorkRecord({ storePath, record: profileRecord, json: hasFlag(args, "--json") });
    return hasFlag(args, "--check") && profile.status === "blocked" ? 1 : 0;
  });
}

async function delegatedWorkTeamOptimizeRemote(
  args: string[],
  serverUrlInput: string,
  mode: DelegatedWorkTeamOptimizationSourceMode,
  deps: DelegatedWorkOptimizationCommandDeps
): Promise<number> {
  const serverUrl = deps.normalizeServerUrl(serverUrlInput);
  const auth = deps.serverAuthFromArgs(args);
  const evalRecordIds = uniqueCliStrings([
    ...valuesAfter(args, "--eval-record-id"),
    ...valuesAfter(args, "--worker-pool-eval-record-id"),
    ...valuesAfter(args, "--supervisor-pool-eval-record-id"),
    ...positionalArgs(args, OPTIMIZE_VALUE_FLAGS)
  ]);
  const surface = delegatedWorkTeamOptimizationSurface(mode);
  const response = await deps.postServerJson(
    serverUrl,
    "/delegated-work-team-optimizations",
    cleanCliJson({
      ...(evalRecordIds.length > 0 ? { evalRecordIds } : {}),
      sourceKinds: delegatedWorkTeamOptimizationSourceKindsForMode(mode),
      ...(valueAfter(args, "--profile-id") !== undefined ? { profileId: valueAfter(args, "--profile-id")! } : {}),
      ...(valueAfter(args, "--profile-record-id") !== undefined ? { profileRecordId: valueAfter(args, "--profile-record-id")! } : {}),
      ...(valueAfter(args, "--created-at") !== undefined ? { createdAt: valueAfter(args, "--created-at")! } : {}),
      ...(valueAfter(args, "--plan-id") !== undefined ? { planId: valueAfter(args, "--plan-id")! } : {}),
      ...(valueAfter(args, "--session-id") !== undefined ? { sessionId: valueAfter(args, "--session-id")! } : {}),
      ...(valueAfter(args, "--status") !== undefined ? { status: valueAfter(args, "--status")! } : {}),
      sourceTags: valuesAfter(args, "--source-tag"),
      ...(optionalInt(args, "--limit") !== undefined ? { limit: optionalInt(args, "--limit")! } : {}),
      source: valueAfter(args, "--source") ?? `omega-cli:${surface}`,
      tags: delegatedWorkTeamOptimizationModeTags(mode, args),
      metadata: {
        source: "omega-cli",
        surface,
        evalRecordIds
      }
    }),
    auth
  );
  const record = deps.remoteDelegatedWorkArtifactRecordFromResponse(response, "/delegated-work-team-optimizations");
  deps.printDelegatedWorkRemoteRecord({ serverUrl, record, json: hasFlag(args, "--json") });
  return hasFlag(args, "--check") && record.status === "blocked" ? 1 : 0;
}

async function delegatedWorkTeamOptimizationSourceRecords(
  store: OmegaDelegatedWorkArtifactStore,
  args: string[],
  mode: DelegatedWorkTeamOptimizationSourceMode
): Promise<OmegaDelegatedWorkArtifactRecord[]> {
  const filterBase = {
    ...(valueAfter(args, "--plan-id") !== undefined ? { planId: valueAfter(args, "--plan-id")! } : {}),
    ...(valueAfter(args, "--session-id") !== undefined ? { sessionId: valueAfter(args, "--session-id")! } : {}),
    ...(valueAfter(args, "--status") !== undefined ? { status: valueAfter(args, "--status")! } : {}),
    tags: valuesAfter(args, "--source-tag"),
    ...(optionalInt(args, "--limit") !== undefined ? { limit: optionalInt(args, "--limit")! } : {})
  };
  const records = (await Promise.all(delegatedWorkTeamOptimizationSourceKindsForMode(mode).map((kind) =>
    store.list({
      ...filterBase,
      kind
    })
  ))).flat();
  return Array.from(new Map(records.map((record) => [record.id, record])).values());
}

function delegatedWorkTeamOptimizationSourceKindsForMode(
  mode: DelegatedWorkTeamOptimizationSourceMode
): Array<"dispatch_run_eval" | "worker_supervisor_pool_eval"> {
  if (mode === "dispatch") {
    return ["dispatch_run_eval"];
  }
  if (mode === "worker_pool") {
    return ["worker_supervisor_pool_eval"];
  }
  return ["dispatch_run_eval", "worker_supervisor_pool_eval"];
}

function delegatedWorkTeamOptimizationSurface(mode: DelegatedWorkTeamOptimizationSourceMode): string {
  return mode === "worker_pool"
    ? "delegated-work-worker-pool-optimize"
    : mode === "mixed"
      ? "delegated-work-team-optimize"
      : "delegated-work-dispatch-run-optimize";
}

function delegatedWorkTeamOptimizationModeLabel(mode: DelegatedWorkTeamOptimizationSourceMode): string {
  return mode === "worker_pool" ? "worker-pool" : mode === "mixed" ? "team" : "dispatch-run";
}

function delegatedWorkTeamOptimizationModeTags(
  mode: DelegatedWorkTeamOptimizationSourceMode,
  args: readonly string[]
): string[] {
  return uniqueCliStrings([
    ...(mode !== "worker_pool" ? ["dispatch-run-optimize"] : []),
    ...(mode !== "dispatch" ? ["worker-pool-optimize", "worker-supervisor-pool"] : []),
    "team-optimization",
    "manager-dispatch",
    ...valuesAfter(args, "--tag")
  ]);
}

function delegatedWorkTeamOptimizationTags(
  profile: ReturnType<typeof createOmegaDelegatedWorkTeamOptimizationProfile>,
  args: readonly string[]
): string[] {
  return uniqueCliStrings([
    ...(profile.dispatchRunEvals > 0 ? ["dispatch-run-optimize"] : []),
    ...(profile.workerPoolEvals > 0 ? ["worker-pool-optimize", "worker-supervisor-pool"] : []),
    "team-optimization",
    "manager-dispatch",
    ...valuesAfter(args, "--tag")
  ]);
}

function delegatedWorkStorePath(args: readonly string[]): string {
  return valueAfter(args, "--store") ??
    valueAfter(args, "--delegated-work-store") ??
    ".omega/delegated-work.json";
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function positionalArgs(args: readonly string[], valueFlags: readonly string[] = []): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    values.push(arg);
  }
  return values;
}

function optionalInt(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function uniqueCliStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function cleanCliJson(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}
