import {
  FileOmegaDelegatedWorkerAdapterStore,
  createDelegatedWorkSessionFromSubagentSession,
  createDelegatedWorkerAdapterSubagentProfile,
  createShellSubagentProfile,
  delegatedWorkerAdapterEnvironment,
  parseOmegaDelegatedWorkerAdapterManifest,
  type AgentMailboxDelivery,
  type AgentMailboxSession,
  type DelegatedWorkerAdapterTaskDelivery,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkerAdapterManifest,
  type OmegaDelegatedWorkerAdapterRecord,
  type OmegaWorkerRuntimeAdmissionRecord,
  type SubagentProfile,
  type SubagentRuntimeKind,
  type SubagentSessionRecord
} from "@omega/core";
import {
  delegatedWorkDeliverySingleWorkerAdapterRecordId,
  delegatedWorkDeliverySingleWorkerRuntimeAdmissionRecordId
} from "./delegated-work-dispatch-helpers.js";
import type { DelegatedWorkWorkerPoolWorkerConfig } from "./delegated-work-worker-pool-command.js";

interface DelegatedWorkMailboxWorkerHelpersServerAuth {
  readonly enabled: boolean;
  readonly headers: Record<string, string>;
}

export interface DelegatedWorkMailboxWorkerResolution {
  readonly task: string;
  readonly profile: SubagentProfile;
  readonly cwd?: string;
  readonly stdin?: string;
  readonly timeoutMs?: number;
  readonly manifest?: OmegaDelegatedWorkerAdapterManifest;
  readonly adapterRecord?: OmegaDelegatedWorkerAdapterRecord;
  readonly workerAdapterRouteSource?: "cli" | "delivery" | "manifest";
}

export interface DelegatedWorkMailboxWorkerHelpersDeps {
  readonly valueAfter: (args: string[], flag: string) => string | undefined;
  readonly valuesAfter: (args: string[], flag: string) => string[];
  readonly optionalInt: (args: string[], flag: string) => number | undefined;
  readonly jsonObjectArg: (args: string[], flag: string) => JsonObject | undefined;
  readonly cleanCliJson: (value: Record<string, unknown>) => JsonObject;
  readonly uniqueCliStrings: (values: readonly string[]) => string[];
  readonly readJsonFile: (filePath: string) => Promise<unknown>;
  readonly isJsonObject: (value: unknown) => value is JsonObject;
  readonly delegatedWorkerAdapterStorePath: (args: string[]) => string;
  readonly subagentRuntimeFromArgs: (args: string[], command: string) => SubagentRuntimeKind;
  readonly envFromArgs: (args: string[]) => Record<string, string> | undefined;
  readonly mergeCliEnv: (
    first: Record<string, string> | undefined,
    second: Record<string, string> | undefined
  ) => Record<string, string> | undefined;
  readonly delegatedWorkerTaskDeliveryFromCli: (value: string) => DelegatedWorkerAdapterTaskDelivery;
  readonly getRemoteWorkerRuntimeAdmissionRecord: (
    serverUrl: string,
    auth: DelegatedWorkMailboxWorkerHelpersServerAuth,
    recordId: string
  ) => Promise<OmegaWorkerRuntimeAdmissionRecord | undefined>;
  readonly delegatedWorkWorkerPoolSaveRuntimeAdmissionAdapter: (
    store: FileOmegaDelegatedWorkerAdapterStore,
    admissionRecord: OmegaWorkerRuntimeAdmissionRecord,
    worker: Pick<DelegatedWorkWorkerPoolWorkerConfig, "workerId" | "adapterId" | "adapterRecordId" | "workerRuntimeAdmissionSelection">,
    args: string[],
    source?: {
      readonly source: "file" | "server";
      readonly storePath?: string;
      readonly serverUrl?: string;
    }
  ) => Promise<OmegaDelegatedWorkerAdapterRecord>;
}

export async function delegatedWorkMailboxWorkerFromArgs(
  args: string[],
  task: string,
  deps: DelegatedWorkMailboxWorkerHelpersDeps,
  delivery?: AgentMailboxDelivery,
  remote?: {
    readonly serverUrl: string;
    readonly auth: DelegatedWorkMailboxWorkerHelpersServerAuth;
  }
): Promise<DelegatedWorkMailboxWorkerResolution> {
  const explicitAdapterRecordId = deps.valueAfter(args, "--adapter-id") ?? deps.valueAfter(args, "--worker-adapter-id");
  const deliveryAdapterRecordId = explicitAdapterRecordId === undefined && delivery !== undefined
    ? delegatedWorkDeliverySingleWorkerAdapterRecordId(delivery)
    : undefined;
  const adapterRecordId = explicitAdapterRecordId ?? deliveryAdapterRecordId;
  const adapterStorePath = deps.delegatedWorkerAdapterStorePath(args);
  const adapterPath = adapterRecordId === undefined ? deps.valueAfter(args, "--adapter") ??
    deps.valueAfter(args, "--manifest") ??
    deps.valueAfter(args, "--adapter-manifest") : undefined;
  const timeoutMs = deps.optionalInt(args, "--timeout-ms");
  if (adapterRecordId !== undefined || adapterPath !== undefined) {
    const adapterStore = new FileOmegaDelegatedWorkerAdapterStore(adapterStorePath);
    let adapterRecord = adapterRecordId !== undefined
      ? await adapterStore.get(adapterRecordId)
      : undefined;
    if (
      adapterRecordId !== undefined &&
      adapterRecord === undefined &&
      explicitAdapterRecordId === undefined &&
      delivery !== undefined &&
      remote !== undefined
    ) {
      const admissionRecordId = delegatedWorkDeliverySingleWorkerRuntimeAdmissionRecordId(delivery);
      if (admissionRecordId !== undefined) {
        const admissionRecord = await deps.getRemoteWorkerRuntimeAdmissionRecord(remote.serverUrl, remote.auth, admissionRecordId);
        if (admissionRecord !== undefined) {
          adapterRecord = await deps.delegatedWorkWorkerPoolSaveRuntimeAdmissionAdapter(
            adapterStore,
            admissionRecord,
            {
              workerId: delivery.message.to.id,
              adapterRecordId
            },
            args,
            { source: "server", serverUrl: remote.serverUrl }
          );
        }
      }
    }
    if (adapterRecordId !== undefined && adapterRecord === undefined) {
      throw new Error(`Delegated worker adapter record not found: ${adapterRecordId}`);
    }
    const manifest = adapterRecord !== undefined
      ? adapterRecord.manifest
      : parseOmegaDelegatedWorkerAdapterManifest(await deps.readJsonFile(adapterPath!));
    const taskDelivery = deps.valueAfter(args, "--task-delivery") !== undefined
      ? deps.delegatedWorkerTaskDeliveryFromCli(deps.valueAfter(args, "--task-delivery")!)
      : manifest.taskDelivery;
    const resolvedEnv = deps.mergeCliEnv(
      delegatedWorkerAdapterEnvironment(manifest, process.env),
      deps.envFromArgs(args)
    );
    const cwdArg = deps.valueAfter(args, "--cwd") ?? manifest.cwd;
    const stdinArg = deps.valueAfter(args, "--stdin");
    return {
      task,
      profile: createDelegatedWorkerAdapterSubagentProfile(manifest, {
        task,
        args: deps.valuesAfter(args, "--arg"),
        cwd: ".",
        ...(resolvedEnv !== undefined ? { env: resolvedEnv } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        taskDelivery,
        ...(deps.valueAfter(args, "--profile-id") !== undefined ? { profileId: deps.valueAfter(args, "--profile-id")! } : {}),
        ...(deps.valueAfter(args, "--profile-name") !== undefined ? { profileName: deps.valueAfter(args, "--profile-name")! } : {})
      }),
      ...(cwdArg !== undefined ? { cwd: cwdArg } : {}),
      ...(stdinArg !== undefined || taskDelivery !== "stdin" ? { stdin: stdinArg ?? "" } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      manifest,
      ...(adapterRecord !== undefined ? { adapterRecord } : {}),
      workerAdapterRouteSource: adapterRecordId !== undefined
        ? explicitAdapterRecordId !== undefined
          ? "cli"
          : "delivery"
        : "manifest"
    };
  }

  const childCommand = deps.valueAfter(args, "--command");
  if (!childCommand) {
    throw new Error("Usage: omega delegated-work mailbox-run <sessionId> --to <workerId> --command <cli>|--adapter-id <id>|--adapter <manifest.json>|delivery workerAdapterRecordId [--mailbox-store .omega/agent-mailboxes.json|--server http://127.0.0.1:8787] [--store .omega/delegated-work.json]");
  }
  const runtime = deps.subagentRuntimeFromArgs(args, childCommand);
  const env = deps.envFromArgs(args);
  const cwdArg = deps.valueAfter(args, "--cwd");
  const stdinArg = deps.valueAfter(args, "--stdin");
  return {
    task,
    profile: createShellSubagentProfile({
      id: deps.valueAfter(args, "--profile-id") ?? `mailbox_${runtime}`,
      name: deps.valueAfter(args, "--profile-name") ?? `${runtime} mailbox worker`,
      runtime,
      command: childCommand,
      args: deps.valuesAfter(args, "--arg"),
      cwd: ".",
      ...(env !== undefined ? { env } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {})
    }),
    ...(cwdArg !== undefined ? { cwd: cwdArg } : {}),
    ...(stdinArg !== undefined ? { stdin: stdinArg } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {})
  };
}

export function delegatedWorkMailboxLoweringOptions(
  args: string[],
  session: AgentMailboxSession,
  delivery: AgentMailboxDelivery,
  manifest: OmegaDelegatedWorkerAdapterManifest | undefined,
  deps: DelegatedWorkMailboxWorkerHelpersDeps,
  adapterRecord?: OmegaDelegatedWorkerAdapterRecord | undefined
): NonNullable<Parameters<typeof createDelegatedWorkSessionFromSubagentSession>[1]> {
  const base = delegatedWorkFromSubagentOptions(args, deps);
  const deliveryMetadata = deps.isJsonObject(delivery.metadata) ? delivery.metadata : {};
  const messageMetadata = deps.isJsonObject(delivery.message.metadata) ? delivery.message.metadata : {};
  const adapterRecordMetadata = deps.isJsonObject(adapterRecord?.metadata) ? adapterRecord.metadata : {};
  return {
    ...base,
    ...(base.planId !== undefined ? { planId: base.planId } : {}),
    ...(base.workItemId !== undefined
      ? { workItemId: base.workItemId }
      : delivery.message.taskId !== undefined
        ? { workItemId: delivery.message.taskId }
        : session.taskId !== undefined
          ? { workItemId: session.taskId }
          : {}),
    artifactRefs: deps.uniqueCliStrings([
      ...(base.artifactRefs ?? []),
      ...(delivery.message.artifactRefs ?? [])
    ]),
    proofReceiptRefs: deps.uniqueCliStrings([
      ...(base.proofReceiptRefs ?? [])
    ]),
    evidenceRefs: deps.uniqueCliStrings([
      ...(base.evidenceRefs ?? []),
      ...delivery.evidenceRefs,
      `omega://agent-mailbox-deliveries/${delivery.id}`
    ]),
    metadata: deps.cleanCliJson({
      ...adapterRecordMetadata,
      ...deliveryMetadata,
      ...messageMetadata,
      mailboxSessionId: session.id,
      mailboxDeliveryId: delivery.id,
      mailboxMessageId: delivery.message.id,
      mailboxSequence: delivery.sequence,
      mailboxThreadId: delivery.threadId ?? "",
      mailboxFromId: delivery.message.from.id,
      mailboxToId: delivery.message.to.id,
      mailboxConversationId: delivery.message.conversationId ?? session.conversationId ?? "",
      ...(adapterRecord !== undefined ? { workerAdapterRecordId: adapterRecord.id } : {}),
      ...(manifest !== undefined ? { workerAdapterId: manifest.adapterId, workerAdapterFingerprint: manifest.fingerprint } : {}),
      ...(base.metadata ?? {})
    })
  };
}

export function delegatedWorkSubagentSessionSummary(record: SubagentSessionRecord): JsonObject {
  const result = record.result;
  return {
    id: record.id,
    profileId: record.profileId,
    profileName: record.profileName,
    runtime: record.runtime,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
    ...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
    ...(record.parent !== undefined ? { parent: jsonValue(record.parent) } : {}),
    ...(record.memoryScope !== undefined ? { memoryScope: jsonValue(record.memoryScope) } : {}),
    budget: { maxDurationMs: record.budget.maxDurationMs },
    replayUri: `omega://subagent-sessions/${record.id}/replay`,
    ...(result !== undefined
      ? {
          result: {
            id: result.id,
            status: result.status,
            startedAt: result.startedAt,
            endedAt: result.endedAt,
            durationMs: result.durationMs,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            cancelled: result.cancelled,
            timeoutMs: result.timeoutMs,
            stdoutBytes: result.evidence.stdoutBytes,
            stderrBytes: result.evidence.stderrBytes,
            summary: result.summary
          }
        }
      : {}),
    ...(record.error !== undefined ? { error: record.error } : {})
  };
}

function delegatedWorkFromSubagentOptions(
  args: string[],
  deps: DelegatedWorkMailboxWorkerHelpersDeps
): NonNullable<Parameters<typeof createDelegatedWorkSessionFromSubagentSession>[1]> {
  const planId = deps.valueAfter(args, "--plan-id");
  const workItemId = deps.valueAfter(args, "--work-item-id");
  const contextLeaseIds = deps.valuesAfter(args, "--context-lease-id");
  const worktreeLeaseIds = deps.valuesAfter(args, "--worktree-lease-id");
  const artifactRefs = deps.valuesAfter(args, "--artifact-ref");
  const proofReceiptRefs = deps.uniqueCliStrings([
    ...deps.valuesAfter(args, "--proof-ref"),
    ...deps.valuesAfter(args, "--proof-receipt-ref")
  ]);
  const evidenceRefs = deps.valuesAfter(args, "--evidence-ref");
  const metadata = deps.jsonObjectArg(args, "--metadata-json");
  return {
    ...(planId !== undefined ? { planId } : {}),
    ...(workItemId !== undefined ? { workItemId } : {}),
    ...(contextLeaseIds.length > 0 ? { contextLeaseIds } : {}),
    ...(worktreeLeaseIds.length > 0 ? { worktreeLeaseIds } : {}),
    ...(artifactRefs.length > 0 ? { artifactRefs } : {}),
    ...(proofReceiptRefs.length > 0 ? { proofReceiptRefs } : {}),
    ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function jsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}
