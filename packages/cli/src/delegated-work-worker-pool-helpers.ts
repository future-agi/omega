import {
  FileAgentMailboxStore,
  agentMailboxDeliveryToJson,
  type AgentMailboxDelivery,
  type AgentMailboxSnapshot,
  type JsonObject
} from "@omega/core";
import { appendRepeatedValueFlags, appendSingleValueFlags, forwardedId } from "./cli-arg-forwarding.js";
import {
  delegatedWorkWorkerPoolBoolean,
  delegatedWorkWorkerPoolInteger,
  delegatedWorkWorkerPoolString,
  delegatedWorkWorkerPoolStringList
} from "./delegated-work-admission-routing.js";
import { createDelegatedWorkWorkerPoolNativeCodeWorkerMailboxArgs } from "./delegated-work-native-code-worker.js";
import type { DelegatedWorkWorkerPoolWorkerConfig } from "./delegated-work-worker-pool-command.js";

interface DelegatedWorkWorkerPoolLearnedPolicy {
  readonly workerExecutionMode?: "parallel" | "sequential";
  readonly workerConcurrency?: number;
  readonly workerMaxRetries?: number;
}

interface DelegatedWorkWorkerPoolHelpersServerAuth {
  readonly enabled: boolean;
  readonly headers: Record<string, string>;
}

export interface DelegatedWorkWorkerPoolHelpersDeps {
  readonly valueAfter: (args: string[], flag: string) => string | undefined;
  readonly valuesAfter: (args: string[], flag: string) => string[];
  readonly firstPositionalArg: (args: string[], valueFlags?: readonly string[]) => string | undefined;
  readonly optionalInt: (args: string[], flag: string) => number | undefined;
  readonly hasFlag: (args: string[], flag: string) => boolean;
  readonly readJsonFile: (filePath: string) => Promise<unknown>;
  readonly isJsonObject: (value: unknown) => value is JsonObject;
  readonly cleanCliJson: (value: Record<string, unknown>) => JsonObject;
  readonly uniqueCliStrings: (values: readonly string[]) => string[];
  readonly sanitizeCliId: (value: string) => string;
  readonly workerPoolValueFlags: readonly string[];
  readonly delegatedWorkWorkerPoolAdapterStorePath: (
    args: string[],
    config: JsonObject | undefined,
    withDefault: boolean
  ) => string | undefined;
  readonly appendDelegatedWorkMailboxRunInteractiveFlags: (target: string[], source: string[]) => void;
  readonly appendRemoteAgentMailboxDelivery: (
    serverUrl: string,
    auth: DelegatedWorkWorkerPoolHelpersServerAuth,
    sessionId: string,
    input: JsonObject
  ) => Promise<AgentMailboxDelivery>;
}

export async function delegatedWorkWorkerPoolConfig(
  args: string[],
  deps: DelegatedWorkWorkerPoolHelpersDeps
): Promise<JsonObject | undefined> {
  const configPath = deps.valueAfter(args, "--config") ??
    deps.valueAfter(args, "--config-file") ??
    deps.valueAfter(args, "--pool-file");
  if (configPath === undefined) {
    return undefined;
  }
  const parsed = await deps.readJsonFile(configPath);
  if (!deps.isJsonObject(parsed)) {
    throw new Error(`Delegated-work worker pool config must be a JSON object: ${configPath}`);
  }
  return parsed;
}

export function delegatedWorkWorkerPoolSessionId(
  args: string[],
  config: JsonObject | undefined,
  deps: DelegatedWorkWorkerPoolHelpersDeps
): string {
  const sessionId = deps.valueAfter(args, "--session-id") ??
    deps.valueAfter(args, "--id") ??
    delegatedWorkWorkerPoolString(config, "sessionId", "session") ??
    deps.firstPositionalArg(args, deps.workerPoolValueFlags);
  if (sessionId === undefined) {
    throw new Error("Usage: omega delegated-work worker-pool <sessionId> --worker agent:worker [--mailbox-store .omega/agent-mailboxes.json|--server http://127.0.0.1:8787] [--json]");
  }
  return sessionId;
}

export function delegatedWorkWorkerPoolWorkers(
  args: string[],
  config: JsonObject | undefined,
  snapshot: AgentMailboxSnapshot,
  deps: DelegatedWorkWorkerPoolHelpersDeps
): DelegatedWorkWorkerPoolWorkerConfig[] {
  const workers: DelegatedWorkWorkerPoolWorkerConfig[] = [];
  const configured = Array.isArray(config?.workers) ? config.workers.filter(deps.isJsonObject) : [];
  for (const worker of configured) {
    const workerId = delegatedWorkWorkerPoolString(worker, "workerId", "to", "id");
    if (workerId === undefined) {
      continue;
    }
    workers.push(deps.cleanCliJson({
      workerId,
      adapterId: delegatedWorkWorkerPoolString(worker, "adapterId", "workerAdapterId"),
      adapterRecordId: delegatedWorkWorkerPoolString(worker, "adapterRecordId", "workerAdapterRecordId"),
      workerRuntimeAdmissionRecordId: delegatedWorkWorkerPoolString(
        worker,
        "workerRuntimeAdmissionRecordId",
        "runtimeAdmissionRecordId",
        "admissionRecordId",
        "workerAdmissionRecordId"
      ),
      command: delegatedWorkWorkerPoolString(worker, "command"),
      args: delegatedWorkWorkerPoolStringList(worker, "args", "argv"),
      cwd: delegatedWorkWorkerPoolString(worker, "cwd"),
      claimer: delegatedWorkWorkerPoolString(worker, "claimer", "claimerId"),
      maxDeliveries: delegatedWorkWorkerPoolInteger(worker, "maxDeliveries", "limit"),
      watch: delegatedWorkWorkerPoolBoolean(worker, "watch")
    }) as unknown as DelegatedWorkWorkerPoolWorkerConfig);
  }
  for (const workerId of deps.uniqueCliStrings([
    ...deps.valuesAfter(args, "--worker"),
    ...deps.valuesAfter(args, "--worker-id"),
    ...deps.valuesAfter(args, "--to"),
    ...deps.valuesAfter(args, "--to-id")
  ])) {
    workers.push({ workerId });
  }
  if (workers.length === 0) {
    const queuedWorkerIds = deps.uniqueCliStrings(snapshot.deliveries
      .filter((delivery) => delivery.status === "queued")
      .map((delivery) => delivery.message.to.id));
    workers.push(...queuedWorkerIds.map((workerId) => ({ workerId })));
  }
  const seen = new Set<string>();
  return workers.filter((worker) => {
    if (seen.has(worker.workerId)) {
      return false;
    }
    seen.add(worker.workerId);
    return true;
  });
}

export function delegatedWorkWorkerPoolNativeCodeWorkerMailboxArgs(
  args: string[],
  config: JsonObject | undefined,
  worker: DelegatedWorkWorkerPoolWorkerConfig,
  sessionId: string,
  deps: DelegatedWorkWorkerPoolHelpersDeps
): string[] {
  const planId = deps.valueAfter(args, "--plan-id") ?? delegatedWorkWorkerPoolString(config, "planId");
  const maxDeliveries = worker.maxDeliveries ??
    deps.optionalInt(args, "--max-deliveries-per-worker") ??
    deps.optionalInt(args, "--max-deliveries") ??
    delegatedWorkWorkerPoolInteger(config, "maxDeliveriesPerWorker", "maxDeliveries");
  return createDelegatedWorkWorkerPoolNativeCodeWorkerMailboxArgs(args, {
    sessionId,
    mailboxStorePath: delegatedWorkWorkerPoolMailboxStorePath(args, config, deps),
    delegatedWorkStorePath: delegatedWorkWorkerPoolDelegatedWorkStorePath(args, config, deps),
    workerId: worker.workerId,
    ...(planId !== undefined ? { planId } : {}),
    ...(maxDeliveries !== undefined ? { maxDeliveries } : {}),
    ...(worker.watch === true || deps.hasFlag(args, "--watch") || delegatedWorkWorkerPoolBoolean(config, "watch") ? { watch: true } : {}),
    ...(worker.claimer !== undefined ? { claimer: worker.claimer } : {})
  });
}

export function delegatedWorkWorkerPoolMailboxArgs(
  args: string[],
  config: JsonObject | undefined,
  worker: DelegatedWorkWorkerPoolWorkerConfig,
  sessionId: string,
  serverUrl: string | undefined,
  deps: DelegatedWorkWorkerPoolHelpersDeps
): string[] {
  const runArgs = [forwardedId(sessionId), "--to", forwardedId(worker.workerId), "--quiet"];
  if (serverUrl !== undefined) {
    runArgs.push("--server", serverUrl);
    appendSingleValueFlags(runArgs, args, ["--server-api-key-env"]);
  } else {
    runArgs.push("--mailbox-store", delegatedWorkWorkerPoolMailboxStorePath(args, config, deps));
  }
  runArgs.push(
    "--store",
    delegatedWorkWorkerPoolDelegatedWorkStorePath(args, config, deps),
    "--subagent-session-store",
    delegatedWorkWorkerPoolSubagentSessionStorePath(args, config, deps)
  );
  const maxDeliveries = worker.maxDeliveries ??
    deps.optionalInt(args, "--max-deliveries-per-worker") ??
    deps.optionalInt(args, "--max-deliveries") ??
    delegatedWorkWorkerPoolInteger(config, "maxDeliveriesPerWorker", "maxDeliveries");
  if (maxDeliveries !== undefined) {
    runArgs.push("--max-deliveries", String(maxDeliveries));
  }
  if (worker.watch === true || deps.hasFlag(args, "--watch") || delegatedWorkWorkerPoolBoolean(config, "watch")) {
    runArgs.push("--watch");
  }
  const adapterRecordId = worker.adapterRecordId ?? worker.adapterId;
  if (adapterRecordId !== undefined) {
    runArgs.push("--adapter-id", forwardedId(adapterRecordId));
  }
  const adapterStore = worker.adapterStorePath ?? deps.delegatedWorkWorkerPoolAdapterStorePath(args, config, false);
  if (adapterStore !== undefined) {
    runArgs.push("--adapter-store", adapterStore);
  }
  if (worker.command !== undefined) {
    runArgs.push("--command", worker.command);
  } else {
    const command = deps.valueAfter(args, "--command") ?? delegatedWorkWorkerPoolString(config, "command");
    if (command !== undefined) {
      runArgs.push("--command", command);
    }
  }
  if (worker.args !== undefined && worker.args.length > 0) {
    for (const value of worker.args) {
      runArgs.push("--arg", value);
    }
  } else {
    appendRepeatedValueFlags(runArgs, args, ["--arg"]);
  }
  if (worker.cwd !== undefined) {
    runArgs.push("--cwd", worker.cwd);
  }
  if (worker.claimer !== undefined) {
    runArgs.push("--claimer", forwardedId(worker.claimer));
  }
  appendSingleValueFlags(runArgs, args, [
    "--adapter",
    "--manifest",
    "--adapter-manifest",
    "--cwd",
    "--env",
    "--stdin",
    "--timeout-ms",
    "--runtime",
    "--profile-id",
    "--profile-name",
    "--task-prefix",
    "--task-delivery",
    "--claimer",
    "--claimer-id",
    "--claimer-kind",
    "--lease-ms",
    "--intent",
    "--thread-id",
    "--now",
    "--poll-ms",
    "--idle-timeout-ms",
    "--max-idle-polls",
    "--plan-id",
    "--context-lease-id",
    "--worktree-lease-id",
    "--ack-status",
    "--ack-at",
    "--ack-summary",
    "--source",
    "--created-at",
    "--record-metadata-json",
    "--trace-id",
    "--run-id",
    "--trace-out"
  ]);
  appendRepeatedValueFlags(runArgs, args, [
    "--artifact-ref",
    "--proof-ref",
    "--proof-receipt-ref",
    "--evidence-ref",
    "--ack-evidence-ref",
    "--ack-artifact-ref",
    "--tag",
    "--pass-env"
  ]);
  if (deps.hasFlag(args, "--continue-on-failure")) {
    runArgs.push("--continue-on-failure");
  }
  if (deps.hasFlag(args, "--inherit-env")) {
    runArgs.push("--inherit-env");
  }
  deps.appendDelegatedWorkMailboxRunInteractiveFlags(runArgs, args);
  return runArgs;
}

export function delegatedWorkWorkerPoolConcurrency(
  args: string[],
  config: JsonObject | undefined,
  workerCount: number,
  deps: DelegatedWorkWorkerPoolHelpersDeps,
  learnedPolicy?: DelegatedWorkWorkerPoolLearnedPolicy
): number {
  if (workerCount === 0) {
    return 0;
  }
  const explicit = deps.optionalInt(args, "--concurrency") ??
    deps.optionalInt(args, "--max-workers") ??
    deps.optionalInt(args, "--parallel-workers") ??
    delegatedWorkWorkerPoolInteger(config, "concurrency", "maxWorkers", "parallelWorkers");
  if (explicit !== undefined) {
    if (explicit < 1) {
      throw new Error("--concurrency, --max-workers, and --parallel-workers must be greater than zero.");
    }
    return Math.min(workerCount, explicit);
  }
  if (deps.hasFlag(args, "--parallel") || delegatedWorkWorkerPoolBoolean(config, "parallel")) {
    return workerCount;
  }
  if (learnedPolicy?.workerConcurrency !== undefined && learnedPolicy.workerConcurrency > 1) {
    return Math.min(workerCount, learnedPolicy.workerConcurrency);
  }
  if (learnedPolicy?.workerExecutionMode === "parallel") {
    return workerCount;
  }
  return 1;
}

export function delegatedWorkWorkerPoolMaxRetries(
  args: string[],
  config: JsonObject | undefined,
  deps: DelegatedWorkWorkerPoolHelpersDeps,
  learnedPolicy?: DelegatedWorkWorkerPoolLearnedPolicy
): number {
  const explicit = deps.optionalInt(args, "--max-retries") ??
    deps.optionalInt(args, "--retry-limit") ??
    delegatedWorkWorkerPoolInteger(config, "maxRetries", "retryLimit");
  if (explicit !== undefined) {
    if (explicit < 0) {
      throw new Error("--max-retries and --retry-limit must be zero or greater.");
    }
    return explicit;
  }
  if (deps.hasFlag(args, "--retry-failed") || deps.hasFlag(args, "--retry-failed-workers") || delegatedWorkWorkerPoolBoolean(config, "retryFailed", "retryFailedWorkers")) {
    return 1;
  }
  if (learnedPolicy?.workerMaxRetries !== undefined) {
    return Math.max(0, Math.floor(learnedPolicy.workerMaxRetries));
  }
  return 0;
}

export async function delegatedWorkWorkerPoolAppendRetryDeliveries(
  input: {
    readonly args: string[];
    readonly config: JsonObject | undefined;
    readonly snapshot: AgentMailboxSnapshot;
    readonly sourceDeliveryIds: readonly string[];
    readonly workerId: string;
    readonly retryAttempt: number;
    readonly serverUrl?: string | undefined;
    readonly auth?: DelegatedWorkWorkerPoolHelpersServerAuth | undefined;
  },
  deps: DelegatedWorkWorkerPoolHelpersDeps
): Promise<AgentMailboxDelivery[]> {
  const now = new Date().toISOString();
  const sourceIdSet = new Set(input.sourceDeliveryIds);
  const sources = input.snapshot.deliveries.filter((delivery) =>
    sourceIdSet.has(delivery.id) &&
    delivery.message.to.id === input.workerId &&
    (delivery.status === "failed" || delivery.status === "blocked")
  );
  const appended: AgentMailboxDelivery[] = [];
  const localStore = input.serverUrl === undefined
    ? new FileAgentMailboxStore(delegatedWorkWorkerPoolMailboxStorePath(input.args, input.config, deps))
    : undefined;
  for (const source of sources) {
    const retryInput = deps.cleanCliJson({
      id: `retry_${deps.sanitizeCliId(source.id)}_${input.retryAttempt}`,
      sessionId: source.sessionId,
      createdAt: now,
      parentDeliveryId: source.id,
      threadId: source.threadId,
      requiresAck: source.requiresAck,
      expectedResponseBy: source.expectedResponseBy,
      message: {
        ...agentMailboxDeliveryToJson(source).message,
        id: `retry_${deps.sanitizeCliId(source.message.id)}_${input.retryAttempt}`,
        timestamp: now,
        metadata: {
          ...(source.message.metadata ?? {}),
          retryOfDeliveryId: source.id,
          retryAttempt: input.retryAttempt,
          retrySourceStatus: source.status,
          retryPolicy: "worker-pool-bounded-retry"
        }
      },
      evidenceRefs: deps.uniqueCliStrings([
        ...source.evidenceRefs,
        `omega://agent-mailbox-deliveries/${source.id}`
      ]),
      metadata: {
        ...(source.metadata ?? {}),
        retryOfDeliveryId: source.id,
        retryAttempt: input.retryAttempt,
        retrySourceStatus: source.status,
        source: "omega-cli",
        surface: "delegated-work-worker-pool-retry"
      }
    }) as unknown as Parameters<FileAgentMailboxStore["appendDelivery"]>[0];
    if (input.serverUrl !== undefined && input.auth !== undefined) {
      appended.push(await deps.appendRemoteAgentMailboxDelivery(input.serverUrl, input.auth, source.sessionId, retryInput as unknown as JsonObject));
    } else if (localStore !== undefined) {
      appended.push(await localStore.appendDelivery(retryInput));
    }
  }
  return appended;
}

export function delegatedWorkWorkerPoolMailboxStorePath(
  args: string[],
  config: JsonObject | undefined,
  deps: DelegatedWorkWorkerPoolHelpersDeps
): string {
  return deps.valueAfter(args, "--mailbox-store") ??
    deps.valueAfter(args, "--agent-mailbox-store") ??
    delegatedWorkWorkerPoolString(config, "mailboxStore", "agentMailboxStore") ??
    ".omega/agent-mailboxes.json";
}

export function delegatedWorkWorkerPoolDelegatedWorkStorePath(
  args: string[],
  config: JsonObject | undefined,
  deps: DelegatedWorkWorkerPoolHelpersDeps
): string {
  return deps.valueAfter(args, "--store") ??
    deps.valueAfter(args, "--delegated-work-store") ??
    delegatedWorkWorkerPoolString(config, "delegatedWorkStore", "store") ??
    ".omega/delegated-work.json";
}

export function delegatedWorkWorkerPoolSubagentSessionStorePath(
  args: string[],
  config: JsonObject | undefined,
  deps: DelegatedWorkWorkerPoolHelpersDeps
): string {
  return deps.valueAfter(args, "--subagent-session-store") ??
    deps.valueAfter(args, "--session-store") ??
    delegatedWorkWorkerPoolString(config, "subagentSessionStore", "sessionStore") ??
    ".omega/subagent-sessions.json";
}
