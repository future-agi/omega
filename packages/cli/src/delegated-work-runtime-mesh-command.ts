import { writeFile } from "node:fs/promises";
import {
  FileAgentMailboxStore,
  agentMailboxDeliveryToJson,
  agentMailboxSessionToJson,
  createOmegaCapabilityRuntimeMeshPlan,
  isOmegaCapabilityRuntimeMeshPlan,
  type AgentMailboxDelivery,
  type AgentMailboxParticipantRole,
  type AgentMailboxSession,
  type CreateAgentMailboxDeliveryInput,
  type CreateAgentMailboxSessionInput,
  type CreateOmegaCapabilityRuntimeMeshLaneInput,
  type CreateOmegaCapabilityRuntimeMeshPlanInput,
  type JsonObject,
  type JsonValue,
  type OmegaCapabilityRuntimeMeshPlan,
  type OmegaDelegatedWorkArtifactRecord
} from "@omega/core";
import { agentMailboxReference } from "./agent-mailbox-command.js";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";

interface DelegatedWorkRuntimeMeshServerAuth {
  readonly enabled: boolean;
  readonly headers: Record<string, string>;
}

interface DelegatedWorkRuntimeMeshRouteResolution {
  readonly workerAdapterRoutes: ReadonlyMap<string, string>;
  readonly workerRouteMetadata: ReadonlyMap<string, JsonObject>;
  readonly workerRuntimeAdmissions: readonly JsonObject[];
}

export interface DelegatedWorkRuntimeMeshCommandDeps {
  readonly runtimeMeshPlanValueFlags: readonly string[];
  readonly runtimeMeshOpenValueFlags: readonly string[];
  readonly valueAfter: (args: string[], flag: string) => string | undefined;
  readonly valuesAfter: (args: string[], flag: string) => string[];
  readonly firstPositionalArg: (args: string[], valueFlags?: readonly string[]) => string | undefined;
  readonly optionalInt: (args: string[], flag: string) => number | undefined;
  readonly hasFlag: (args: string[], flag: string) => boolean;
  readonly jsonObjectArg: (args: string[], flag: string) => JsonObject | undefined;
  readonly cleanCliJson: (value: Record<string, unknown>) => JsonObject;
  readonly uniqueCliStrings: (values: readonly string[]) => string[];
  readonly sanitizeCliId: (value: string) => string;
  readonly writeJson: (value: unknown) => void;
  readonly delegatedWorkStorePath: (args: string[]) => string;
  readonly delegatedWorkMailboxStorePath: (args: string[]) => string;
  readonly normalizeServerUrl: (input: string) => string;
  readonly serverAuthFromArgs: (args: string[]) => DelegatedWorkRuntimeMeshServerAuth;
  readonly delegatedWorkWorkerRuntimeAdmissionRouteResolution: (
    args: string[],
    config: JsonObject | undefined,
    workerIds: readonly string[],
    remote?: {
      readonly serverUrl: string;
      readonly auth: DelegatedWorkRuntimeMeshServerAuth;
    }
  ) => Promise<DelegatedWorkRuntimeMeshRouteResolution>;
  readonly delegatedWorkDispatchString: (value: JsonValue | undefined) => string | undefined;
  readonly delegatedWorkDispatchStringList: (value: JsonValue | undefined) => string[];
  readonly saveRemoteDelegatedWorkArtifactRecord: (
    serverUrl: string,
    auth: DelegatedWorkRuntimeMeshServerAuth,
    input: JsonObject
  ) => Promise<OmegaDelegatedWorkArtifactRecord>;
  readonly getRemoteDelegatedWorkArtifactRecord: (
    serverUrl: string,
    auth: DelegatedWorkRuntimeMeshServerAuth,
    recordId: string
  ) => Promise<OmegaDelegatedWorkArtifactRecord | undefined>;
  readonly ensureRemoteAgentMailboxSession: (
    serverUrl: string,
    auth: DelegatedWorkRuntimeMeshServerAuth,
    sessionId: string,
    input: JsonObject
  ) => Promise<AgentMailboxSession>;
  readonly appendRemoteAgentMailboxDelivery: (
    serverUrl: string,
    auth: DelegatedWorkRuntimeMeshServerAuth,
    sessionId: string,
    input: JsonObject
  ) => Promise<AgentMailboxDelivery>;
}

export async function delegatedWorkRuntimeMeshPlanCommand(
  args: string[],
  deps: DelegatedWorkRuntimeMeshCommandDeps
): Promise<number> {
  const serverUrlInput = deps.valueAfter(args, "--server") ?? deps.valueAfter(args, "--server-url");
  const serverUrl = serverUrlInput !== undefined ? deps.normalizeServerUrl(serverUrlInput) : undefined;
  const auth = serverUrl !== undefined ? deps.serverAuthFromArgs(args) : undefined;
  const objective = deps.valueAfter(args, "--objective") ??
    deps.valueAfter(args, "--task") ??
    deps.valueAfter(args, "--mission") ??
    deps.firstPositionalArg(args, deps.runtimeMeshPlanValueFlags);
  if (objective === undefined) {
    throw new Error("Usage: omega delegated-work runtime-mesh-plan --objective \"...\" --lane agent:impl=implementer [--worker-runtime-admission-auto] [--store .omega/delegated-work.json|--server http://127.0.0.1:8787] [--json]");
  }
  const baseLanes = delegatedWorkRuntimeMeshLanesFromArgs(args, deps);
  if (baseLanes.length === 0) {
    throw new Error("omega delegated-work runtime-mesh-plan requires at least one --lane or --worker.");
  }
  const routeResolution = await deps.delegatedWorkWorkerRuntimeAdmissionRouteResolution(
    args,
    undefined,
    baseLanes.map((lane) => lane.workerId),
    serverUrl !== undefined && auth !== undefined ? { serverUrl, auth } : undefined
  );
  const lanes = baseLanes.map((lane) => delegatedWorkRuntimeMeshLaneWithRoute(
    lane,
    routeResolution.workerAdapterRoutes.get(lane.workerId),
    routeResolution.workerRouteMetadata.get(lane.workerId),
    deps
  ));
  const meshId = deps.valueAfter(args, "--mesh-id") ?? deps.valueAfter(args, "--runtime-mesh-id") ?? deps.valueAfter(args, "--id");
  const createdAt = deps.valueAfter(args, "--created-at");
  const updatedAt = deps.valueAfter(args, "--updated-at");
  const status = delegatedWorkRuntimeMeshStatusFromCli(deps.valueAfter(args, "--status"));
  const planId = deps.valueAfter(args, "--plan-id");
  const sessionId = deps.valueAfter(args, "--session-id");
  const dispatchPlanRecordId = deps.valueAfter(args, "--dispatch-plan-record-id");
  const dispatchRunRecordId = deps.valueAfter(args, "--dispatch-run-record-id");
  const workerPoolRecordId = deps.valueAfter(args, "--worker-pool-record-id");
  const plan = createOmegaCapabilityRuntimeMeshPlan({
    ...(meshId !== undefined ? { meshId } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(status !== undefined ? { status } : {}),
    objective,
    coordinator: agentMailboxReference(
      deps.valueAfter(args, "--coordinator") ?? deps.valueAfter(args, "--coordinator-id") ?? deps.valueAfter(args, "--main") ?? "agent:main",
      deps.valueAfter(args, "--coordinator-kind") ?? "agent"
    ),
    ...(planId !== undefined ? { planId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(dispatchPlanRecordId !== undefined ? { dispatchPlanRecordId } : {}),
    ...(dispatchRunRecordId !== undefined ? { dispatchRunRecordId } : {}),
    ...(workerPoolRecordId !== undefined ? { workerPoolRecordId } : {}),
    lanes,
    controlPolicy: delegatedWorkRuntimeMeshControlPolicyFromArgs(args, deps),
    checkpointPolicy: delegatedWorkRuntimeMeshCheckpointPolicyFromArgs(args, deps),
    evidenceRefs: deps.valuesAfter(args, "--evidence-ref"),
    metadata: deps.cleanCliJson({
      surface: "delegated-work-runtime-mesh-plan",
      workerRuntimeAdmissions: routeResolution.workerRuntimeAdmissions,
      ...(deps.jsonObjectArg(args, "--metadata-json") ?? {})
    })
  });
  const recordId = deps.valueAfter(args, "--record-id");
  const recordInput = {
    artifact: plan,
    ...(recordId !== undefined ? { id: recordId } : {}),
    source: deps.valueAfter(args, "--source") ?? "omega-cli:delegated-work-runtime-mesh-plan",
    tags: deps.uniqueCliStrings(["runtime-mesh-plan", "capability-runtime-mesh", ...deps.valuesAfter(args, "--tag")])
  };
  const storePath = deps.delegatedWorkStorePath(args);
  const record = serverUrl !== undefined && auth !== undefined
    ? await deps.saveRemoteDelegatedWorkArtifactRecord(serverUrl, auth, deps.cleanCliJson(recordInput))
    : await withDelegatedWorkArtifactStore(storePath, (store) => store.save(recordInput));
  const outPath = deps.valueAfter(args, "--out");
  if (outPath !== undefined) {
    await writeFile(outPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  }
  if (deps.hasFlag(args, "--json")) {
    deps.writeJson(deps.cleanCliJson({
      ...(serverUrl !== undefined ? { serverUrl } : { storePath }),
      record,
      workerRuntimeAdmissions: routeResolution.workerRuntimeAdmissions,
      ...(outPath !== undefined ? { out: outPath } : {})
    }));
  } else {
    process.stdout.write([
      `Runtime mesh plan: ${record.id}`,
      `Status: ${plan.status}`,
      `Lanes: ${plan.metrics.lanes}`,
      `Admitted: ${plan.metrics.admittedLanes}`,
      `Control-ready: ${plan.metrics.controlReadyLanes}`,
      serverUrl !== undefined ? `Server: ${serverUrl}` : `Store: ${storePath}`
    ].join("\n") + "\n");
  }
  return 0;
}

export async function delegatedWorkRuntimeMeshOpenCommand(
  args: string[],
  deps: DelegatedWorkRuntimeMeshCommandDeps
): Promise<number> {
  const serverUrlInput = deps.valueAfter(args, "--server") ?? deps.valueAfter(args, "--server-url");
  const serverUrl = serverUrlInput !== undefined ? deps.normalizeServerUrl(serverUrlInput) : undefined;
  const auth = serverUrl !== undefined ? deps.serverAuthFromArgs(args) : undefined;
  const recordId = deps.valueAfter(args, "--mesh-record-id") ??
    deps.valueAfter(args, "--runtime-mesh-record-id") ??
    deps.valueAfter(args, "--record-id") ??
    deps.valueAfter(args, "--id") ??
    deps.firstPositionalArg(args, deps.runtimeMeshOpenValueFlags);
  if (recordId === undefined) {
    throw new Error("Usage: omega delegated-work runtime-mesh-open <meshRecordId> [--store .omega/delegated-work.json] [--mailbox-store .omega/agent-mailboxes.json|--server http://127.0.0.1:8787] [--json]");
  }
  const storePath = deps.delegatedWorkStorePath(args);
  const mailboxStorePath = deps.delegatedWorkMailboxStorePath(args);
  const record = serverUrl !== undefined && auth !== undefined
    ? await deps.getRemoteDelegatedWorkArtifactRecord(serverUrl, auth, recordId)
    : await withDelegatedWorkArtifactStore(storePath, (store) => store.get(recordId));
  if (record === undefined) {
    throw new Error(`Capability runtime mesh plan record not found: ${recordId}`);
  }
  if (!isOmegaCapabilityRuntimeMeshPlan(record.artifact)) {
    throw new Error(`Delegated-work record is ${record.kind}, expected capability_runtime_mesh_plan: ${recordId}`);
  }
  const mailboxInputs = delegatedWorkRuntimeMeshMailboxInputs(args, record.id, record.artifact, deps);
  const session = serverUrl !== undefined && auth !== undefined
    ? await deps.ensureRemoteAgentMailboxSession(serverUrl, auth, mailboxInputs.session.id, mailboxInputs.session as unknown as JsonObject)
    : await new FileAgentMailboxStore(mailboxStorePath).saveSession(mailboxInputs.session);
  const deliveries: AgentMailboxDelivery[] = [];
  if (serverUrl !== undefined && auth !== undefined) {
    for (const deliveryInput of mailboxInputs.deliveries) {
      deliveries.push(await deps.appendRemoteAgentMailboxDelivery(serverUrl, auth, session.id, deliveryInput as unknown as JsonObject));
    }
  } else {
    const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
    for (const deliveryInput of mailboxInputs.deliveries) {
      deliveries.push(await mailboxStore.appendDelivery(deliveryInput));
    }
  }
  if (deps.hasFlag(args, "--json")) {
    deps.writeJson(deps.cleanCliJson({
      ...(serverUrl !== undefined ? { serverUrl } : { mailboxStorePath, storePath }),
      meshRecord: record,
      session: agentMailboxSessionToJson(session),
      deliveries: deliveries.map(agentMailboxDeliveryToJson),
      workerIds: record.artifact.lanes.map((lane) => lane.workerId)
    }));
  } else {
    process.stdout.write([
      `Runtime mesh mailbox: ${session.id}`,
      `Mesh record: ${record.id}`,
      `Deliveries: ${deliveries.length}`,
      serverUrl !== undefined ? `Server: ${serverUrl}` : `Mailbox store: ${mailboxStorePath}`
    ].join("\n") + "\n");
  }
  return 0;
}

interface DelegatedWorkRuntimeMeshMailboxInputs {
  readonly session: CreateAgentMailboxSessionInput & { readonly id: string };
  readonly deliveries: readonly CreateAgentMailboxDeliveryInput[];
}

function delegatedWorkRuntimeMeshMailboxInputs(
  args: string[],
  meshRecordId: string,
  mesh: OmegaCapabilityRuntimeMeshPlan,
  deps: DelegatedWorkRuntimeMeshCommandDeps
): DelegatedWorkRuntimeMeshMailboxInputs {
  const sessionId = deps.valueAfter(args, "--session-id") ?? mesh.sessionId ?? `runtime-mesh-${deps.sanitizeCliId(mesh.meshId)}`;
  const createdAt = deps.valueAfter(args, "--created-at") ?? new Date().toISOString();
  const updatedAt = deps.valueAfter(args, "--updated-at") ?? createdAt;
  const threadId = deps.valueAfter(args, "--thread-id") ?? `thread_${deps.sanitizeCliId(sessionId)}`;
  const conversationId = deps.valueAfter(args, "--conversation-id");
  const taskId = deps.valueAfter(args, "--task-id") ?? `runtime-mesh-${deps.sanitizeCliId(mesh.meshId)}`;
  const traceId = deps.valueAfter(args, "--trace-id");
  const meshRecordRef = `omega://delegated-work-artifact-records/${meshRecordId}`;
  const participants = [
    {
      endpoint: mesh.coordinator,
      role: "main" as const,
      required: true,
      metadata: {
        runtimeMeshRole: "coordinator",
        runtimeMeshId: mesh.meshId,
        runtimeMeshRecordId: meshRecordId
      }
    },
    ...mesh.lanes.map((lane) => ({
      endpoint: agentMailboxReference(lane.workerId, "subagent"),
      role: delegatedWorkRuntimeMeshMailboxRole(lane.roles),
      required: true,
      capabilities: lane.capabilityRefs,
      metadata: deps.cleanCliJson({
        runtimeMeshRole: "lane",
        runtimeMeshId: mesh.meshId,
        runtimeMeshRecordId: meshRecordId,
        runtimeMeshLaneId: lane.laneId,
        laneRoles: lane.roles,
        workerAdapterRecordId: lane.adapterRecordId,
        workerRuntimeAdmissionRecordId: lane.workerRuntimeAdmissionRecordId
      })
    }))
  ];
  const session: CreateAgentMailboxSessionInput & { readonly id: string } = deps.cleanCliJson({
    id: sessionId,
    objective: mesh.objective,
    status: "open",
    createdAt,
    updatedAt,
    ...(conversationId !== undefined ? { conversationId } : {}),
    taskId,
    ...(traceId !== undefined ? { traceId } : {}),
    participants,
    policy: {
      requireAcknowledgement: !deps.hasFlag(args, "--no-ack"),
      allowedIntentKinds: ["delegation", "status", "request", "response", "approval", "context", "event"],
      metadata: {
        runtimeMeshId: mesh.meshId,
        runtimeMeshRecordId: meshRecordId,
        controlPolicy: mesh.controlPolicy,
        checkpointPolicy: mesh.checkpointPolicy
      }
    },
    evidenceRefs: deps.uniqueCliStrings([
      meshRecordRef,
      ...mesh.evidenceRefs,
      ...deps.valuesAfter(args, "--evidence-ref")
    ]),
    metadata: deps.cleanCliJson({
      surface: "delegated-work-runtime-mesh-open",
      runtimeMeshProtocol: mesh.protocol,
      runtimeMeshId: mesh.meshId,
      runtimeMeshRecordId: meshRecordId,
      runtimeMeshFingerprint: mesh.fingerprint,
      runtimeMeshStatus: mesh.status,
      runtimeMeshMetrics: mesh.metrics,
      ...(deps.jsonObjectArg(args, "--metadata-json") ?? {})
    })
  }) as unknown as CreateAgentMailboxSessionInput & { readonly id: string };
  const deliveries = mesh.lanes.map((lane, index) => delegatedWorkRuntimeMeshLaneDeliveryInput({
    args,
    mesh,
    meshRecordId,
    meshRecordRef,
    lane,
    sessionId,
    threadId,
    taskId,
    createdAt,
    index,
    deps,
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(traceId !== undefined ? { traceId } : {})
  }));
  return { session, deliveries };
}

function delegatedWorkRuntimeMeshMailboxRole(roles: readonly string[]): AgentMailboxParticipantRole {
  if (roles.includes("reviewer")) return "reviewer";
  if (roles.includes("integrator")) return "integrator";
  return "worker";
}

function delegatedWorkRuntimeMeshLaneDeliveryInput(input: {
  readonly args: string[];
  readonly mesh: OmegaCapabilityRuntimeMeshPlan;
  readonly meshRecordId: string;
  readonly meshRecordRef: string;
  readonly lane: OmegaCapabilityRuntimeMeshPlan["lanes"][number];
  readonly sessionId: string;
  readonly threadId: string;
  readonly taskId: string;
  readonly conversationId?: string;
  readonly traceId?: string;
  readonly createdAt: string;
  readonly index: number;
  readonly deps: DelegatedWorkRuntimeMeshCommandDeps;
}): CreateAgentMailboxDeliveryInput {
  const deliveryPrefix = input.deps.valueAfter(input.args, "--delivery-prefix") ?? "runtime_mesh_delivery";
  const messagePrefix = input.deps.valueAfter(input.args, "--message-prefix") ?? "runtime_mesh_msg";
  const laneTaskId = `${input.taskId}:${input.lane.laneId}`;
  const contentPrefix = input.deps.valueAfter(input.args, "--content-prefix");
  const laneObjective = input.lane.objective ?? input.mesh.objective;
  const content = contentPrefix !== undefined ? `${contentPrefix}\n${laneObjective}` : laneObjective;
  const routeMetadata = delegatedWorkRuntimeMeshLaneRouteMetadata(input.lane, input.mesh, input.meshRecordId, input.deps);
  return input.deps.cleanCliJson({
    id: `${deliveryPrefix}_${input.deps.sanitizeCliId(input.sessionId)}_${input.index + 1}_${input.deps.sanitizeCliId(input.lane.laneId)}`,
    sessionId: input.sessionId,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    availableAt: input.deps.valueAfter(input.args, "--available-at"),
    expiresAt: input.deps.valueAfter(input.args, "--expires-at"),
    threadId: input.threadId,
    requiresAck: !input.deps.hasFlag(input.args, "--no-ack"),
    expectedResponseBy: input.deps.valueAfter(input.args, "--expected-response-by"),
    message: {
      id: `${messagePrefix}_${input.deps.sanitizeCliId(input.sessionId)}_${input.index + 1}_${input.deps.sanitizeCliId(input.lane.laneId)}`,
      ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
      taskId: laneTaskId,
      from: input.mesh.coordinator,
      to: agentMailboxReference(input.lane.workerId, "subagent"),
      intent: "delegation",
      content,
      contextRefs: input.lane.contextLeaseIds,
      artifactRefs: [input.meshRecordRef],
      traceRefs: input.traceId !== undefined ? [input.traceId] : [],
      timestamp: input.createdAt,
      metadata: routeMetadata
    },
    evidenceRefs: input.deps.uniqueCliStrings([
      input.meshRecordRef,
      ...input.lane.evidenceRefs,
      ...input.deps.valuesAfter(input.args, "--evidence-ref")
    ]),
    metadata: routeMetadata
  }) as unknown as CreateAgentMailboxDeliveryInput;
}

function delegatedWorkRuntimeMeshLaneRouteMetadata(
  lane: OmegaCapabilityRuntimeMeshPlan["lanes"][number],
  mesh: OmegaCapabilityRuntimeMeshPlan,
  meshRecordId: string,
  deps: DelegatedWorkRuntimeMeshCommandDeps
): JsonObject {
  return deps.cleanCliJson({
    source: "omega-cli",
    surface: "delegated-work-runtime-mesh-open",
    runtimeMeshProtocol: mesh.protocol,
    runtimeMeshId: mesh.meshId,
    runtimeMeshRecordId: meshRecordId,
    runtimeMeshFingerprint: mesh.fingerprint,
    runtimeMeshLaneId: lane.laneId,
    runtimeMeshLaneStatus: lane.status,
    runtimeMeshObjective: mesh.objective,
    laneRoles: lane.roles,
    laneCapabilityRefs: lane.capabilityRefs,
    workerId: lane.workerId,
    workerAdapterId: lane.adapterId,
    workerAdapterRecordId: lane.adapterRecordId,
    workerRuntimeAdmissionRecordId: lane.workerRuntimeAdmissionRecordId,
    workerRuntimeAdmissionId: lane.workerRuntimeAdmissionId,
    workerRuntimeId: lane.workerRuntimeId,
    workerRuntimeEvalId: lane.workerRuntimeEvalId,
    workerRuntimeEvalScore: lane.workerRuntimeEvalScore,
    workerRuntimeAdmissionStatus: lane.workerRuntimeAdmissionStatus,
    workerRuntimeAdmissionSelection: lane.workerRuntimeAdmissionSelection,
    workerRuntimeControlReady: lane.workerRuntimeControlReady,
    workerRuntimeControlAnswers: lane.workerRuntimeControlAnswers,
    workerRuntimeQuestionEvents: lane.workerRuntimeQuestionEvents,
    workerRuntimeAnsweredQuestionRate: lane.workerRuntimeAnsweredQuestionRate,
    controlPolicy: mesh.controlPolicy,
    checkpointPolicy: mesh.checkpointPolicy
  });
}

interface DelegatedWorkRuntimeMeshLaneCliInput {
  readonly workerId: string;
  readonly roles: readonly string[];
  readonly objective?: string;
  readonly capabilityRefs: readonly string[];
  readonly contextLeaseIds: readonly string[];
  readonly worktreeLeaseIds: readonly string[];
  readonly evidenceRefs: readonly string[];
}

function delegatedWorkRuntimeMeshLanesFromArgs(
  args: string[],
  deps: DelegatedWorkRuntimeMeshCommandDeps
): DelegatedWorkRuntimeMeshLaneCliInput[] {
  const lanes = new Map<string, DelegatedWorkRuntimeMeshLaneCliInput>();
  const mergeLane = (input: Partial<DelegatedWorkRuntimeMeshLaneCliInput> & { readonly workerId: string }): void => {
    const workerId = input.workerId.trim();
    if (!workerId) {
      return;
    }
    const current = lanes.get(workerId);
    const objective = input.objective ?? current?.objective;
    lanes.set(workerId, {
      workerId,
      roles: deps.uniqueCliStrings([...(current?.roles ?? []), ...(input.roles ?? [])]),
      ...(objective !== undefined ? { objective } : {}),
      capabilityRefs: deps.uniqueCliStrings([...(current?.capabilityRefs ?? []), ...(input.capabilityRefs ?? [])]),
      contextLeaseIds: deps.uniqueCliStrings([...(current?.contextLeaseIds ?? []), ...(input.contextLeaseIds ?? [])]),
      worktreeLeaseIds: deps.uniqueCliStrings([...(current?.worktreeLeaseIds ?? []), ...(input.worktreeLeaseIds ?? [])]),
      evidenceRefs: deps.uniqueCliStrings([...(current?.evidenceRefs ?? []), ...(input.evidenceRefs ?? [])])
    });
  };
  for (const value of [...deps.valuesAfter(args, "--lane"), ...deps.valuesAfter(args, "--runtime-lane")]) {
    const parsed = delegatedWorkRuntimeMeshLaneFromCli(value, deps);
    mergeLane(parsed);
  }
  for (const workerId of deps.uniqueCliStrings([...deps.valuesAfter(args, "--worker"), ...deps.valuesAfter(args, "--worker-id")])) {
    mergeLane({ workerId, roles: [] });
  }
  for (const value of deps.valuesAfter(args, "--lane-role")) {
    const route = delegatedWorkRuntimeMeshStringRoute(value, "--lane-role");
    mergeLane({ workerId: route.workerId, roles: deps.delegatedWorkDispatchStringList(route.value) });
  }
  for (const value of deps.valuesAfter(args, "--lane-objective")) {
    const route = delegatedWorkRuntimeMeshStringRoute(value, "--lane-objective");
    mergeLane({ workerId: route.workerId, objective: route.value });
  }
  for (const value of deps.valuesAfter(args, "--lane-capability")) {
    const route = delegatedWorkRuntimeMeshStringRoute(value, "--lane-capability");
    mergeLane({ workerId: route.workerId, capabilityRefs: deps.delegatedWorkDispatchStringList(route.value) });
  }
  for (const value of deps.valuesAfter(args, "--lane-context-lease")) {
    const route = delegatedWorkRuntimeMeshStringRoute(value, "--lane-context-lease");
    mergeLane({ workerId: route.workerId, contextLeaseIds: deps.delegatedWorkDispatchStringList(route.value) });
  }
  for (const value of deps.valuesAfter(args, "--lane-worktree-lease")) {
    const route = delegatedWorkRuntimeMeshStringRoute(value, "--lane-worktree-lease");
    mergeLane({ workerId: route.workerId, worktreeLeaseIds: deps.delegatedWorkDispatchStringList(route.value) });
  }
  return [...lanes.values()];
}

function delegatedWorkRuntimeMeshLaneFromCli(
  value: string,
  deps: DelegatedWorkRuntimeMeshCommandDeps
): DelegatedWorkRuntimeMeshLaneCliInput {
  const route = value.includes("=")
    ? delegatedWorkRuntimeMeshStringRoute(value, "--lane")
    : { workerId: value.trim(), value: "" };
  if (!route.workerId) {
    throw new Error("--lane requires a worker id.");
  }
  return {
    workerId: route.workerId,
    roles: deps.delegatedWorkDispatchStringList(route.value),
    capabilityRefs: [],
    contextLeaseIds: [],
    worktreeLeaseIds: [],
    evidenceRefs: []
  };
}

function delegatedWorkRuntimeMeshStringRoute(value: string, flag: string): { readonly workerId: string; readonly value: string } {
  const index = value.indexOf("=");
  if (index <= 0 || index === value.length - 1) {
    throw new Error(`${flag} expects workerId=value.`);
  }
  const workerId = value.slice(0, index).trim();
  const routeValue = value.slice(index + 1).trim();
  if (!workerId || !routeValue) {
    throw new Error(`${flag} expects workerId=value.`);
  }
  return { workerId, value: routeValue };
}

function delegatedWorkRuntimeMeshLaneWithRoute(
  lane: DelegatedWorkRuntimeMeshLaneCliInput,
  adapterRecordId: string | undefined,
  routeMetadata: JsonObject | undefined,
  deps: DelegatedWorkRuntimeMeshCommandDeps
): CreateOmegaCapabilityRuntimeMeshLaneInput {
  const admissionRecordId = deps.delegatedWorkDispatchString(routeMetadata?.workerRuntimeAdmissionRecordId);
  const admissionRefEvidence = admissionRecordId !== undefined
    ? [`omega://worker-runtime-admission-records/${admissionRecordId}`]
    : [];
  const adapterRefEvidence = adapterRecordId !== undefined
    ? [`omega://delegated-worker-adapter-records/${adapterRecordId}`]
    : [];
  const selection = delegatedWorkRuntimeMeshAdmissionSelectionFromMetadata(routeMetadata, deps);
  return deps.cleanCliJson({
    laneId: `runtime-lane-${deps.sanitizeCliId(lane.workerId)}`,
    workerId: lane.workerId,
    objective: lane.objective,
    roles: deps.uniqueCliStrings([
      ...lane.roles,
      ...deps.delegatedWorkDispatchStringList(routeMetadata?.roles)
    ]),
    capabilityRefs: deps.uniqueCliStrings([
      ...lane.capabilityRefs,
      ...deps.delegatedWorkDispatchStringList(routeMetadata?.capabilityRefs)
    ]),
    adapterId: deps.delegatedWorkDispatchString(routeMetadata?.workerAdapterId),
    adapterRecordId,
    runtimeKind: deps.delegatedWorkDispatchString(routeMetadata?.runtimeKind),
    workerRuntimeAdmissionRecordId: admissionRecordId,
    workerRuntimeAdmissionId: deps.delegatedWorkDispatchString(routeMetadata?.workerRuntimeAdmissionId),
    workerRuntimeId: deps.delegatedWorkDispatchString(routeMetadata?.workerRuntimeId),
    workerRuntimeEvalId: deps.delegatedWorkDispatchString(routeMetadata?.workerRuntimeEvalId),
    workerRuntimeEvalScore: typeof routeMetadata?.workerRuntimeEvalScore === "number" ? routeMetadata.workerRuntimeEvalScore : undefined,
    workerRuntimeAdmissionStatus: deps.delegatedWorkDispatchString(routeMetadata?.workerRuntimeAdmissionStatus),
    workerRuntimeAdmissionSelection: selection,
    workerRuntimeControlReady: typeof routeMetadata?.workerRuntimeControlReady === "boolean" ? routeMetadata.workerRuntimeControlReady : undefined,
    workerRuntimeControlAnswers: typeof routeMetadata?.workerRuntimeControlAnswers === "number" ? routeMetadata.workerRuntimeControlAnswers : undefined,
    workerRuntimeQuestionEvents: typeof routeMetadata?.workerRuntimeQuestionEvents === "number" ? routeMetadata.workerRuntimeQuestionEvents : undefined,
    workerRuntimeAnsweredQuestionRate: typeof routeMetadata?.workerRuntimeAnsweredQuestionRate === "number" ? routeMetadata.workerRuntimeAnsweredQuestionRate : undefined,
    contextLeaseIds: lane.contextLeaseIds,
    worktreeLeaseIds: lane.worktreeLeaseIds,
    evidenceRefs: deps.uniqueCliStrings([
      ...lane.evidenceRefs,
      ...admissionRefEvidence,
      ...adapterRefEvidence
    ]),
    metadata: routeMetadata
  }) as unknown as CreateOmegaCapabilityRuntimeMeshLaneInput;
}

function delegatedWorkRuntimeMeshControlPolicyFromArgs(
  args: string[],
  deps: DelegatedWorkRuntimeMeshCommandDeps
): NonNullable<CreateOmegaCapabilityRuntimeMeshPlanInput["controlPolicy"]> {
  return deps.cleanCliJson({
    requiresControlReady: !deps.hasFlag(args, "--allow-control-unproven-worker-runtime-admission") &&
      !deps.hasFlag(args, "--allow-control-unproven-worker-runtime-admission-auto") &&
      !deps.hasFlag(args, "--allow-control-unproven"),
    answerChannel: delegatedWorkRuntimeMeshAnswerChannelFromCli(deps.valueAfter(args, "--answer-channel")),
    maxOpenQuestions: deps.optionalInt(args, "--max-open-questions"),
    questionTimeoutMs: deps.optionalInt(args, "--question-timeout-ms")
  }) as NonNullable<CreateOmegaCapabilityRuntimeMeshPlanInput["controlPolicy"]>;
}

function delegatedWorkRuntimeMeshCheckpointPolicyFromArgs(
  args: string[],
  deps: DelegatedWorkRuntimeMeshCommandDeps
): NonNullable<CreateOmegaCapabilityRuntimeMeshPlanInput["checkpointPolicy"]> {
  return deps.cleanCliJson({
    proofBeforeContinue: !deps.hasFlag(args, "--no-proof-before-continue"),
    checkpointEveryTurns: deps.optionalInt(args, "--checkpoint-every-turns"),
    checkpointEveryMs: deps.optionalInt(args, "--checkpoint-every-ms"),
    requiredEvidenceRefs: deps.valuesAfter(args, "--required-evidence-ref")
  }) as NonNullable<CreateOmegaCapabilityRuntimeMeshPlanInput["checkpointPolicy"]>;
}

function delegatedWorkRuntimeMeshAnswerChannelFromCli(value: string | undefined): "mailbox" | "control_file" | "custom" {
  const normalized = (value ?? "mailbox").trim().replace(/-/g, "_");
  if (normalized === "mailbox" || normalized === "control_file" || normalized === "custom") {
    return normalized;
  }
  throw new Error(`Unsupported runtime mesh answer channel: ${value}`);
}

function delegatedWorkRuntimeMeshStatusFromCli(value: string | undefined): "draft" | "ready" | "active" | "blocked" | "closed" | undefined {
  if (value === undefined) {
    return undefined;
  }
  const normalized = value.trim().replace(/-/g, "_");
  if (normalized === "draft" || normalized === "ready" || normalized === "active" || normalized === "blocked" || normalized === "closed") {
    return normalized;
  }
  throw new Error(`Unsupported runtime mesh status: ${value}`);
}

function delegatedWorkRuntimeMeshAdmissionSelectionFromMetadata(
  routeMetadata: JsonObject | undefined,
  deps: DelegatedWorkRuntimeMeshCommandDeps
): "auto" | "explicit" | undefined {
  const selection = deps.delegatedWorkDispatchString(routeMetadata?.workerRuntimeAdmissionSelection);
  if (selection === "auto" || selection === "explicit") {
    return selection;
  }
  return undefined;
}
