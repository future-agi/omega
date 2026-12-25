import {
  agentMailboxDeliveryToJson,
  agentMailboxSessionToJson,
  omegaDelegatedWorkArtifactRecordToJson,
  omegaDelegatedWorkDispatchPlanToMailboxInputs,
  summarizeAgentMailboxDelivery,
  type AgentMailboxDelivery,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkDispatchPlan
} from "@omega/core";
import { appendBooleanFlags, appendRepeatedValueFlags, appendSingleValueFlags, forwardedId, idRefusal } from "./cli-arg-forwarding.js";
import type { RefusedWorker } from "./delegated-work-refused-worker.js";
import type {
  DelegatedWorkDispatchLearnedPolicy,
  DelegatedWorkDispatchPlanPrintInput,
  DelegatedWorkDispatchRunMailboxArgsContext
} from "./delegated-work-dispatch-command.js";

type DispatchPlanMailboxInputs = ReturnType<typeof omegaDelegatedWorkDispatchPlanToMailboxInputs>;

export function printDelegatedWorkDispatchPlanResult(input: DelegatedWorkDispatchPlanPrintInput): void {
  const summaries = input.deliveries.map((delivery) => summarizeAgentMailboxDelivery(delivery));
  const dispatchPlanRecordMetadata = input.dispatchPlanRecord !== undefined && isJsonObject(input.dispatchPlanRecord.metadata)
    ? input.dispatchPlanRecord.metadata
    : undefined;
  if (input.json) {
    process.stdout.write(`${JSON.stringify(cleanJson({
      planPath: input.planPath,
      planId: input.planId,
      ...(input.mailboxStorePath !== undefined ? { mailboxStorePath: input.mailboxStorePath } : {}),
      ...(input.delegatedWorkStorePath !== undefined ? { delegatedWorkStorePath: input.delegatedWorkStorePath } : {}),
      ...(input.serverUrl !== undefined ? { serverUrl: input.serverUrl } : {}),
      ...(input.dispatchPlanRecord !== undefined ? { dispatchPlanRecord: omegaDelegatedWorkArtifactRecordToJson(input.dispatchPlanRecord) } : {}),
      ...(isJsonObject(dispatchPlanRecordMetadata?.learnedDispatchPolicy) ? { learnedDispatchPolicy: dispatchPlanRecordMetadata.learnedDispatchPolicy } : {}),
      ...(isJsonObject(dispatchPlanRecordMetadata?.workerAdapterRoutes) ? { workerAdapterRoutes: dispatchPlanRecordMetadata.workerAdapterRoutes } : {}),
      ...(Array.isArray(dispatchPlanRecordMetadata?.workerRuntimeAdmissions) ? { workerRuntimeAdmissions: dispatchPlanRecordMetadata.workerRuntimeAdmissions } : {}),
      session: agentMailboxSessionToJson(input.session),
      deliveries: input.deliveries.map(agentMailboxDeliveryToJson),
      summaries,
      dispatched: input.deliveries.length
    }), null, 2)}\n`);
    return;
  }
  process.stdout.write([
    `Dispatch plan: ${input.planId}`,
    `Session: ${input.session.id}`,
    `Dispatched: ${input.deliveries.length}`,
    input.dispatchPlanRecord !== undefined ? `Dispatch record: ${input.dispatchPlanRecord.id}` : undefined,
    input.serverUrl !== undefined ? `Server: ${input.serverUrl}` : `Store: ${input.mailboxStorePath ?? "unknown"}`,
    input.delegatedWorkStorePath !== undefined ? `Delegated-work store: ${input.delegatedWorkStorePath}` : undefined,
    ...input.deliveries.map((delivery, index) => `- ${delivery.id} ${summaries[index]?.fromId ?? delivery.message.from.id}->${summaries[index]?.toId ?? delivery.message.to.id} ${delivery.message.taskId ?? ""}`.trim())
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
}

export function delegatedWorkDispatchPlanMailboxInputsWithRecord(
  sessionInput: DispatchPlanMailboxInputs["session"],
  deliveryInputs: DispatchPlanMailboxInputs["deliveries"],
  record: OmegaDelegatedWorkArtifactRecord
): DispatchPlanMailboxInputs {
  const recordRef = delegatedWorkDispatchPlanRecordRef(record);
  const sessionJson = sessionInput as unknown as JsonObject;
  const sessionMetadata = isJsonObject(sessionJson.metadata) ? sessionJson.metadata : {};
  const session = cleanJson({
    ...sessionJson,
    evidenceRefs: uniqueStrings([
      ...stringArray(sessionJson.evidenceRefs),
      recordRef
    ]),
    metadata: {
      ...sessionMetadata,
      dispatchPlanRecordId: record.id,
      dispatchPlanRecordRef: recordRef
    }
  }) as unknown as DispatchPlanMailboxInputs["session"];
  const deliveries = deliveryInputs.map((deliveryInput) => {
    const deliveryJson = deliveryInput as unknown as JsonObject;
    const message = isJsonObject(deliveryJson.message) ? deliveryJson.message : {};
    const messageMetadata = isJsonObject(message.metadata) ? message.metadata : {};
    const deliveryMetadata = isJsonObject(deliveryJson.metadata) ? deliveryJson.metadata : {};
    return cleanJson({
      ...deliveryJson,
      evidenceRefs: uniqueStrings([
        ...stringArray(deliveryJson.evidenceRefs),
        recordRef
      ]),
      message: {
        ...message,
        metadata: {
          ...messageMetadata,
          dispatchPlanRecordId: record.id,
          dispatchPlanRecordRef: recordRef
        }
      },
      metadata: {
        ...deliveryMetadata,
        dispatchPlanRecordId: record.id,
        dispatchPlanRecordRef: recordRef
      }
    }) as unknown as DispatchPlanMailboxInputs["deliveries"][number];
  });
  return { session, deliveries };
}

export function delegatedWorkDispatchPlanRecordRef(record: OmegaDelegatedWorkArtifactRecord): string {
  return `omega://delegated-work-artifact-records/${record.id}`;
}

export function delegatedWorkDispatchRunWorkerConcurrency(
  args: string[],
  workerCount: number,
  learnedPolicy?: DelegatedWorkDispatchLearnedPolicy
): number {
  if (workerCount === 0) {
    return 0;
  }
  const explicit = optionalInt(args, "--concurrency") ??
    optionalInt(args, "--max-workers") ??
    optionalInt(args, "--parallel-workers");
  if (explicit !== undefined) {
    if (explicit < 1) {
      throw new Error("--concurrency, --max-workers, and --parallel-workers must be greater than zero.");
    }
    return Math.min(workerCount, explicit);
  }
  if (hasFlag(args, "--parallel")) {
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

export function delegatedWorkDispatchRunMailboxArgs(
  args: string[],
  context: DelegatedWorkDispatchRunMailboxArgsContext
): string[] {
  const runArgs = [
    forwardedId(context.sessionId),
    "--mailbox-store",
    context.mailboxStorePath,
    "--store",
    context.delegatedWorkStorePath,
    "--subagent-session-store",
    context.subagentSessionStorePath,
    "--to",
    forwardedId(context.workerId),
    "--max-deliveries",
    String(context.deliveryCount),
    "--plan-id",
    forwardedId(context.planId),
    "--quiet"
  ];
  if (context.workerAdapterRecordId !== undefined) {
    runArgs.push("--adapter-id", forwardedId(context.workerAdapterRecordId));
    appendSingleValueFlags(runArgs, args, [
      "--adapter-store",
      "--worker-adapter-store"
    ]);
  } else {
    appendSingleValueFlags(runArgs, args, [
      "--adapter",
      "--manifest",
      "--adapter-manifest",
      "--adapter-id",
      "--worker-adapter-id",
      "--adapter-store",
      "--worker-adapter-store"
    ]);
  }
  appendSingleValueFlags(runArgs, args, [
    "--command",
    "--cwd",
    "--stdin",
    "--timeout-ms",
    "--runtime",
    "--profile-id",
    "--profile-name",
    "--task-prefix",
    "--task-delivery",
    "--claimer-kind",
    "--lease-ms",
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
    "--arg",
    "--env",
    "--pass-env",
    "--artifact-ref",
    "--proof-ref",
    "--proof-receipt-ref",
    "--evidence-ref",
    "--ack-evidence-ref",
    "--ack-artifact-ref",
    "--tag"
  ]);
  if (hasFlag(args, "--continue-on-failure")) {
    runArgs.push("--continue-on-failure");
  }
  if (hasFlag(args, "--inherit-env")) {
    runArgs.push("--inherit-env");
  }
  appendDelegatedWorkMailboxRunInteractiveFlags(runArgs, args);
  return runArgs;
}

export function delegatedWorkDispatchRunWorkerAdapterId(
  workerId: string,
  deliveries: readonly AgentMailboxDelivery[],
  routes: ReadonlyMap<string, string>
): string | undefined {
  const routed = routes.get(workerId);
  if (routed !== undefined) {
    return routed;
  }
  const deliveryAdapterIds = uniqueStrings(deliveries.flatMap(delegatedWorkDeliveryWorkerAdapterIds));
  if (deliveryAdapterIds.length > 1) {
    throw new Error(`Worker ${workerId} has multiple adapter routes in dispatch deliveries: ${deliveryAdapterIds.join(", ")}`);
  }
  return deliveryAdapterIds[0];
}

/**
 * Refuses a plan whose own ids no worker can be started for, or which gives one worker two adapters. dispatch-run asks
 * before it saves anything, so the corrected plan can use the same session id.
 */
export function assertDelegatedWorkDispatchPlanRuns(
  plan: OmegaDelegatedWorkDispatchPlan,
  routes: ReadonlyMap<string, string>,
  nativeCodeWorker: boolean
): void {
  forwardedId(plan.planId);
  forwardedId(plan.sessionId);
  const deliveries = omegaDelegatedWorkDispatchPlanToMailboxInputs(plan).deliveries as unknown as AgentMailboxDelivery[];
  for (const { refusal } of delegatedWorkDispatchRunRefusedWorkers(deliveries, routes, nativeCodeWorker).values()) {
    throw new Error(refusal);
  }
  for (const workerId of uniqueStrings(deliveries.map((delivery) => delivery.message.to.id))) {
    delegatedWorkDispatchRunWorkerAdapterId(workerId, deliveries.filter((delivery) => delivery.message.to.id === workerId), routes);
  }
}

/** The workers that cannot be started for their own id, or for the adapter id a message gives them. */
export function delegatedWorkDispatchRunRefusedWorkers(
  deliveries: readonly AgentMailboxDelivery[],
  routes: ReadonlyMap<string, string>,
  nativeCodeWorker: boolean
): Map<string, RefusedWorker> {
  const refused = new Map<string, RefusedWorker>();
  for (const delivery of deliveries) {
    const workerId = delivery.message.to.id;
    const adapterIds = nativeCodeWorker || routes.has(workerId) ? [] : delegatedWorkDeliveryWorkerAdapterIds(delivery);
    const refusal = [workerId, ...adapterIds].map(idRefusal).find((reason) => reason !== undefined);
    if (refusal === undefined) continue;
    const earlier = refused.get(workerId);
    refused.set(workerId, { workerId, refusal: earlier?.refusal ?? refusal, deliveries: [...(earlier?.deliveries ?? []), delivery] });
  }
  return refused;
}

export function delegatedWorkDispatchString(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export function delegatedWorkDispatchStringList(value: JsonValue | undefined): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim());
  }
  if (typeof value === "string" && value.trim() !== "") {
    return value.split(",").map((entry) => entry.trim()).filter(Boolean);
  }
  return [];
}

export function appendDelegatedWorkMailboxRunInteractiveFlags(target: string[], source: string[]): void {
  appendBooleanFlags(target, source, [
    "--emit-interactive-turns",
    "--interactive-turns",
    "--worker-session-turns",
    "--parse-worker-events",
    "--worker-events",
    "--worker-event-lines",
    "--worker-control-poll-server",
    "--worker-control-poll-hosted",
    "--worker-control-poll",
    "--hosted-worker-control",
    "--worker-control-stream-server",
    "--worker-control-stream-hosted",
    "--hosted-worker-control-stream",
    "--no-worker-control-poll-ack",
    "--no-worker-control-stream-ack"
  ]);
  appendSingleValueFlags(target, source, [
    "--interactive-supervisor",
    "--interactive-supervisor-id",
    "--interactive-supervisor-kind",
    "--interactive-progress-content",
    "--interactive-result-content",
    "--worker-event-prefix",
    "--worker-event-max",
    "--worker-control-responder",
    "--worker-control-responder-file",
    "--worker-control-responder-json",
    "--worker-control-answer",
    "--worker-control-answer-json",
    "--worker-control-answer-file",
    "--worker-control-answer-command",
    "--worker-control-answer-cwd",
    "--worker-control-answer-timeout-ms",
    "--worker-control-poll-ms",
    "--worker-control-poll-timeout-ms",
    "--worker-question-responder",
    "--worker-question-responder-file",
    "--worker-question-responder-json",
    "--worker-question-answer",
    "--worker-question-answer-json",
    "--worker-question-answer-file",
    "--worker-question-answer-command",
    "--worker-question-answer-cwd",
    "--worker-question-answer-timeout-ms"
  ]);
  appendRepeatedValueFlags(target, source, [
    "--worker-control-answer-arg",
    "--worker-question-answer-arg"
  ]);
}

function delegatedWorkDeliveryWorkerAdapterIds(delivery: AgentMailboxDelivery): string[] {
  const messageMetadata = isJsonObject(delivery.message.metadata) ? delivery.message.metadata : {};
  const deliveryMetadata = isJsonObject(delivery.metadata) ? delivery.metadata : {};
  return [
    delegatedWorkDispatchString(messageMetadata.workerAdapterRecordId),
    delegatedWorkDispatchString(messageMetadata.workerAdapterId),
    delegatedWorkDispatchString(deliveryMetadata.workerAdapterRecordId),
    delegatedWorkDispatchString(deliveryMetadata.workerAdapterId)
  ].filter((value): value is string => value !== undefined);
}

export function delegatedWorkDeliverySingleWorkerAdapterRecordId(delivery: AgentMailboxDelivery): string | undefined {
  const messageMetadata = isJsonObject(delivery.message.metadata) ? delivery.message.metadata : {};
  const deliveryMetadata = isJsonObject(delivery.metadata) ? delivery.metadata : {};
  const recordIds = uniqueStrings([
    delegatedWorkDispatchString(messageMetadata.workerAdapterRecordId),
    delegatedWorkDispatchString(deliveryMetadata.workerAdapterRecordId)
  ].filter((value): value is string => value !== undefined));
  if (recordIds.length > 1) {
    throw new Error(`Mailbox delivery ${delivery.id} has multiple worker adapter record routes: ${recordIds.join(", ")}`);
  }
  if (recordIds.length === 1) {
    return recordIds[0];
  }
  const adapterIds = uniqueStrings([
    delegatedWorkDispatchString(messageMetadata.workerAdapterId),
    delegatedWorkDispatchString(deliveryMetadata.workerAdapterId)
  ].filter((value): value is string => value !== undefined));
  if (adapterIds.length > 1) {
    throw new Error(`Mailbox delivery ${delivery.id} has multiple worker adapter routes: ${adapterIds.join(", ")}`);
  }
  return adapterIds[0];
}

export function delegatedWorkDeliverySingleWorkerRuntimeAdmissionRecordId(delivery: AgentMailboxDelivery): string | undefined {
  const messageMetadata = isJsonObject(delivery.message.metadata) ? delivery.message.metadata : {};
  const deliveryMetadata = isJsonObject(delivery.metadata) ? delivery.metadata : {};
  const recordIds = uniqueStrings([
    delegatedWorkDispatchString(messageMetadata.workerRuntimeAdmissionRecordId),
    delegatedWorkDispatchString(messageMetadata.workerAdmissionRecordId),
    delegatedWorkDispatchString(deliveryMetadata.workerRuntimeAdmissionRecordId),
    delegatedWorkDispatchString(deliveryMetadata.workerAdmissionRecordId)
  ].filter((value): value is string => value !== undefined));
  if (recordIds.length > 1) {
    throw new Error(`Mailbox delivery ${delivery.id} has multiple worker runtime admission routes: ${recordIds.join(", ")}`);
  }
  return recordIds[0];
}

function optionalInt(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function cleanJson(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
