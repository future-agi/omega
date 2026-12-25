import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { createId, nowIso } from "./id.js";
import { withFileStoreLock } from "./file-store-lock.js";
import type { PermissionGrantRecord, PermissionRequestRecord } from "./permissions.js";
import type { AgentSpec, JsonObject } from "./types.js";

export type PersonalAgentProcessStatus = "starting" | "running" | "stopping" | "stopped" | "failed";
export type PersonalAgentSessionKind = "local" | "channel" | "subagent" | "workflow" | "realtime";
export type PersonalAgentSessionStatus = "active" | "idle" | "closed";
export type PersonalAgentChannelStatus = "bound" | "paused" | "disconnected";
export type PersonalAgentProcessEventSeverity = "debug" | "info" | "warn" | "error";

export interface PersonalAgentProcessCapability {
  readonly id: string;
  readonly label: string;
  readonly status: "ready" | "adapter-required" | "planned";
  readonly metadata?: JsonObject;
}

export interface PersonalAgentSession {
  readonly id: string;
  readonly kind: PersonalAgentSessionKind;
  readonly status: PersonalAgentSessionStatus;
  readonly title?: string;
  readonly channelBindingId?: string;
  readonly durableRunId?: string;
  readonly workflowRunId?: string;
  readonly subagentRunId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastEventAt?: string;
  readonly metadata?: JsonObject;
}

export interface PersonalAgentChannelBinding {
  readonly id: string;
  readonly connectorId: string;
  readonly channelId: string;
  readonly status: PersonalAgentChannelStatus;
  readonly address?: string;
  readonly sessionId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly metadata?: JsonObject;
}

export interface PersonalAgentProcessEvent {
  readonly id: string;
  readonly kind: string;
  readonly severity: PersonalAgentProcessEventSeverity;
  readonly message: string;
  readonly createdAt: string;
  readonly sessionId?: string;
  readonly channelBindingId?: string;
  readonly metadata?: JsonObject;
}

export interface PersonalAgentProcessRecord {
  readonly id: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly status: PersonalAgentProcessStatus;
  readonly pid?: number;
  readonly host?: string;
  readonly port?: number;
  readonly serverUrl?: string;
  readonly workspaceRoot?: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly heartbeatAt?: string;
  readonly stoppedAt?: string;
  readonly stopReason?: string;
  readonly sessions: readonly PersonalAgentSession[];
  readonly channelBindings: readonly PersonalAgentChannelBinding[];
  readonly events: readonly PersonalAgentProcessEvent[];
  readonly capabilities: readonly PersonalAgentProcessCapability[];
  readonly metadata?: JsonObject;
}

export interface PersonalAgentProcessStartInput {
  readonly agent: AgentSpec;
  readonly pid?: number;
  readonly host?: string;
  readonly port?: number;
  readonly serverUrl?: string;
  readonly workspaceRoot?: string;
  readonly capabilities?: readonly PersonalAgentProcessCapability[];
  readonly metadata?: JsonObject;
}

export interface PersonalAgentProcessPatch {
  readonly status?: PersonalAgentProcessStatus;
  readonly pid?: number;
  readonly host?: string;
  readonly port?: number;
  readonly serverUrl?: string;
  readonly workspaceRoot?: string;
  readonly heartbeatAt?: string;
  readonly stoppedAt?: string;
  readonly stopReason?: string;
  readonly sessions?: readonly PersonalAgentSession[];
  readonly channelBindings?: readonly PersonalAgentChannelBinding[];
  readonly events?: readonly PersonalAgentProcessEvent[];
  readonly capabilities?: readonly PersonalAgentProcessCapability[];
  readonly metadata?: JsonObject;
}

export interface PersonalAgentSessionInput {
  readonly kind: PersonalAgentSessionKind;
  readonly title?: string;
  readonly channelBindingId?: string;
  readonly durableRunId?: string;
  readonly workflowRunId?: string;
  readonly subagentRunId?: string;
  readonly metadata?: JsonObject;
}

export interface PersonalAgentChannelBindingInput {
  readonly connectorId: string;
  readonly channelId: string;
  readonly address?: string;
  readonly sessionId?: string;
  readonly metadata?: JsonObject;
}

export interface PersonalAgentProcessEventInput {
  readonly kind: string;
  readonly severity?: PersonalAgentProcessEventSeverity;
  readonly message: string;
  readonly sessionId?: string;
  readonly channelBindingId?: string;
  readonly metadata?: JsonObject;
}

export interface PersonalAgentPermissionPromptSyncInput {
  readonly requests: readonly PermissionRequestRecord[];
  readonly grants?: readonly PermissionGrantRecord[];
}

export interface PersonalAgentProcessStore {
  create(input: PersonalAgentProcessStartInput): Promise<PersonalAgentProcessRecord>;
  get(id: string): Promise<PersonalAgentProcessRecord | undefined>;
  list(): Promise<PersonalAgentProcessRecord[]>;
  update(id: string, patch: PersonalAgentProcessPatch): Promise<PersonalAgentProcessRecord>;
  // Optional atomic mutation: derive the patch from the current record inside the persistence transaction.
  updateWith?(id: string, makePatch: (current: PersonalAgentProcessRecord) => PersonalAgentProcessPatch): Promise<PersonalAgentProcessRecord>;
}

export class InMemoryPersonalAgentProcessStore implements PersonalAgentProcessStore {
  private readonly records = new Map<string, PersonalAgentProcessRecord>();

  async create(input: PersonalAgentProcessStartInput): Promise<PersonalAgentProcessRecord> {
    const record = createPersonalAgentProcessRecord(input);
    this.records.set(record.id, record);
    return record;
  }

  async get(id: string): Promise<PersonalAgentProcessRecord | undefined> {
    return this.records.get(id);
  }

  async list(): Promise<PersonalAgentProcessRecord[]> {
    return Array.from(this.records.values()).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  async update(id: string, patch: PersonalAgentProcessPatch): Promise<PersonalAgentProcessRecord> {
    const current = await requirePersonalProcess(this, id);
    const updated: PersonalAgentProcessRecord = {
      ...current,
      ...patch,
      updatedAt: nowIso(),
      metadata: {
        ...(current.metadata ?? {}),
        ...(patch.metadata ?? {})
      }
    };
    this.records.set(id, updated);
    return updated;
  }
}

export class FilePersonalAgentProcessStore implements PersonalAgentProcessStore {
  private operation: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async create(input: PersonalAgentProcessStartInput): Promise<PersonalAgentProcessRecord> {
    return this.enqueue(async () => {
      const records = await this.load();
      const record = createPersonalAgentProcessRecord(input);
      records.set(record.id, record);
      await this.flush(records);
      return record;
    });
  }

  async get(id: string): Promise<PersonalAgentProcessRecord | undefined> {
    await this.operation;
    return (await this.load()).get(id);
  }

  async list(): Promise<PersonalAgentProcessRecord[]> {
    await this.operation;
    return Array.from((await this.load()).values()).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  async update(id: string, patch: PersonalAgentProcessPatch): Promise<PersonalAgentProcessRecord> {
    return this.updateWith(id, () => patch);
  }

  async updateWith(id: string, makePatch: (current: PersonalAgentProcessRecord) => PersonalAgentProcessPatch): Promise<PersonalAgentProcessRecord> {
    return this.enqueue(async () => {
      const records = await this.load();
      const current = records.get(id);
      if (!current) {
        throw new Error(`Personal agent process not found: ${id}`);
      }
      const patch = makePatch(current);
      const updated: PersonalAgentProcessRecord = {
        ...current,
        ...patch,
        updatedAt: nowIso(),
        metadata: {
          ...(current.metadata ?? {}),
          ...(patch.metadata ?? {})
        }
      };
      records.set(id, updated);
      await this.flush(records);
      return updated;
    });
  }

  private async load(): Promise<Map<string, PersonalAgentProcessRecord>> {
    try {
      const raw = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      if (Array.isArray(raw)) {
        return new Map(raw.filter(isPersonalAgentProcessRecord).map((record) => [record.id, record]));
      } else {
        return new Map();
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
      return new Map();
    }
  }

  private async flush(snapshot: Map<string, PersonalAgentProcessRecord>): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    const records = Array.from(snapshot.values()).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    await writeFile(tmpPath, `${JSON.stringify(records, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = withFileStoreLock(this.filePath, "personal process store", operation);
    this.operation = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
}

export class PersonalAgentProcessController {
  constructor(private readonly store: PersonalAgentProcessStore) {}

  start(input: PersonalAgentProcessStartInput): Promise<PersonalAgentProcessRecord> {
    return this.store.create(input);
  }

  get(id: string): Promise<PersonalAgentProcessRecord | undefined> {
    return this.store.get(id);
  }

  list(): Promise<PersonalAgentProcessRecord[]> {
    return this.store.list();
  }

  async heartbeat(id: string, metadata?: JsonObject): Promise<PersonalAgentProcessRecord> {
    const current = await requirePersonalProcess(this.store, id);
    const heartbeatAt = nowIso();
    return this.store.update(id, {
      status: current.status === "starting" ? "running" : current.status,
      heartbeatAt,
      ...(metadata !== undefined ? { metadata } : {})
    });
  }

  async requestStop(id: string, reason = "Stop requested."): Promise<PersonalAgentProcessRecord> {
    const makePatch = (current: PersonalAgentProcessRecord): PersonalAgentProcessPatch => {
      if (current.status === "stopped" || current.status === "failed") {
        return { stopReason: current.stopReason ?? reason };
      }
      return {
        status: "stopping",
        stopReason: reason,
        events: [
          ...current.events,
          createPersonalProcessEvent({
            kind: "process.stop_requested",
            severity: "info",
            message: reason
          })
        ]
      };
    };
    if (this.store.updateWith) return this.store.updateWith(id, makePatch);
    return this.store.update(id, makePatch(await requirePersonalProcess(this.store, id)));
  }

  async stop(id: string, reason = "Stopped."): Promise<PersonalAgentProcessRecord> {
    const timestamp = nowIso();
    return this.store.update(id, {
      status: "stopped",
      stoppedAt: timestamp,
      stopReason: reason,
      heartbeatAt: timestamp
    });
  }

  async fail(id: string, reason: string): Promise<PersonalAgentProcessRecord> {
    const timestamp = nowIso();
    return this.store.update(id, {
      status: "failed",
      stoppedAt: timestamp,
      stopReason: reason,
      heartbeatAt: timestamp
    });
  }

  async openSession(id: string, input: PersonalAgentSessionInput): Promise<PersonalAgentProcessRecord> {
    const current = await requirePersonalProcess(this.store, id);
    const timestamp = nowIso();
    const session: PersonalAgentSession = {
      id: createId("personal_session"),
      kind: input.kind,
      status: "active",
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.channelBindingId !== undefined ? { channelBindingId: input.channelBindingId } : {}),
      ...(input.durableRunId !== undefined ? { durableRunId: input.durableRunId } : {}),
      ...(input.workflowRunId !== undefined ? { workflowRunId: input.workflowRunId } : {}),
      ...(input.subagentRunId !== undefined ? { subagentRunId: input.subagentRunId } : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
      lastEventAt: timestamp,
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
    };
    return this.store.update(id, {
      sessions: [...current.sessions, session],
      events: [
        ...current.events,
        createPersonalProcessEvent({
          kind: "session.opened",
          severity: "info",
          message: `Opened ${session.kind} session.`,
          sessionId: session.id
        })
      ]
    });
  }

  async bindChannel(id: string, input: PersonalAgentChannelBindingInput): Promise<PersonalAgentProcessRecord> {
    const current = await requirePersonalProcess(this.store, id);
    const timestamp = nowIso();
    const binding: PersonalAgentChannelBinding = {
      id: createId("channel_binding"),
      connectorId: input.connectorId,
      channelId: input.channelId,
      status: "bound",
      ...(input.address !== undefined ? { address: input.address } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
    };
    return this.store.update(id, {
      channelBindings: [...current.channelBindings, binding],
      events: [
        ...current.events,
        createPersonalProcessEvent({
          kind: "channel.bound",
          severity: "info",
          message: `Bound ${binding.connectorId}:${binding.channelId}.`,
          channelBindingId: binding.id
        })
      ]
    });
  }

  async appendEvent(id: string, input: PersonalAgentProcessEventInput): Promise<PersonalAgentProcessRecord> {
    const current = await requirePersonalProcess(this.store, id);
    const event = createPersonalProcessEvent(input);
    const sessions = current.sessions.map((session) =>
      session.id === event.sessionId
        ? {
            ...session,
            updatedAt: event.createdAt,
            lastEventAt: event.createdAt
          }
        : session
    );
    return this.store.update(id, {
      sessions,
      events: [...current.events, event]
    });
  }

  async syncPermissionPrompts(id: string, input: PersonalAgentPermissionPromptSyncInput): Promise<PersonalAgentProcessRecord> {
    const current = await requirePersonalProcess(this.store, id);
    const prompted = permissionRequestIdsForEvent(current.events, "permission.prompt");
    const resolved = permissionRequestIdsForEvent(current.events, "permission.resolved");
    const grantsByRequest = grantsByRequestId(ownField(input, "grants") ?? []); // the input's own list, never Object.prototype's (PPOLL-GRANTS-c)
    const events = [...current.events];

    for (const request of [...input.requests].sort((left, right) => left.requestedAt.localeCompare(right.requestedAt))) {
      if (request.status === "pending") {
        if (!prompted.has(request.id)) {
          if (pushSyncedEvent(events, request, () => permissionPromptEvent(request))) prompted.add(request.id);
          // A request the permission listings refuse is skipped: one permission.refused event names it and why, and the rest sync (PPOLL-GRANTS-c, lead ruling 309 (10)).
        }
        continue;
      }

      if (!resolved.has(request.id)) {
        if (pushSyncedEvent(events, request, () => permissionResolvedEvent(request, grantsByRequest.get(request.id) ?? []))) resolved.add(request.id);
        // Likewise for a decided request (PPOLL-GRANTS-c, lead ruling 309 (10)).
      }
    }

    if (events.length === current.events.length) {
      return current;
    }
    return this.store.update(id, { events });
  }
}

export function summarizePersonalAgentProcess(record: PersonalAgentProcessRecord): JsonObject {
  return {
    id: record.id,
    agentId: record.agentId,
    agentName: record.agentName,
    status: record.status,
    pid: record.pid ?? null,
    host: record.host ?? null,
    port: record.port ?? null,
    serverUrl: record.serverUrl ?? null,
    workspaceRoot: record.workspaceRoot ?? null,
    startedAt: record.startedAt,
    updatedAt: record.updatedAt,
    heartbeatAt: record.heartbeatAt ?? null,
    stoppedAt: record.stoppedAt ?? null,
    stopReason: record.stopReason ?? null,
    sessions: record.sessions.length,
    activeSessions: record.sessions.filter((session) => session.status === "active").length,
    channelBindings: record.channelBindings.length,
    events: record.events.length,
    capabilities: record.capabilities.map((capability) => ({
      id: capability.id,
      label: capability.label,
      status: capability.status,
      metadata: capability.metadata ?? null
    })),
    metadata: record.metadata ?? null
  };
}

export function latestPersonalAgentProcess(records: readonly PersonalAgentProcessRecord[]): PersonalAgentProcessRecord | undefined {
  return [...records].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
}

function createPersonalAgentProcessRecord(input: PersonalAgentProcessStartInput): PersonalAgentProcessRecord {
  const timestamp = nowIso();
  const event = createPersonalProcessEvent({
    kind: "process.started",
    severity: "info",
    message: `Started personal agent process for ${input.agent.id}.`
  });
  return {
    id: createId("personal_process"),
    agentId: input.agent.id,
    agentName: input.agent.name,
    status: "running",
    ...(input.pid !== undefined ? { pid: input.pid } : {}),
    ...(input.host !== undefined ? { host: input.host } : {}),
    ...(input.port !== undefined ? { port: input.port } : {}),
    ...(input.serverUrl !== undefined ? { serverUrl: input.serverUrl } : {}),
    ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
    startedAt: timestamp,
    updatedAt: timestamp,
    heartbeatAt: timestamp,
    sessions: [],
    channelBindings: [],
    events: [event],
    capabilities: input.capabilities ?? [],
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  };
}

function createPersonalProcessEvent(input: PersonalAgentProcessEventInput): PersonalAgentProcessEvent {
  return {
    id: createId("personal_evt"),
    kind: input.kind,
    severity: input.severity ?? "info",
    message: input.message,
    createdAt: nowIso(),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.channelBindingId !== undefined ? { channelBindingId: input.channelBindingId } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  };
}

function permissionPromptEvent(request: PermissionRequestRecord): PersonalAgentProcessEventInput {
  return {
    kind: "permission.prompt",
    severity: permissionPromptSeverity(request),
    message: `Permission required for ${request.toolName}: ${request.reason}`,
    sessionId: listedBinding(request, "sessionId") as string, // as the permission listings read it (PPOLL-GRANTS-c)
    metadata: permissionRequestMetadata(request)
  };
}

function permissionResolvedEvent(
  request: PermissionRequestRecord,
  grants: readonly PermissionGrantRecord[]
): PersonalAgentProcessEventInput {
  return {
    kind: "permission.resolved",
    severity: request.status === "approved" ? "info" : "warn",
    message: `Permission ${request.status} for ${request.toolName}.`,
    sessionId: listedBinding(request, "sessionId") as string, // as the permission listings read it (PPOLL-GRANTS-c)
    metadata: {
      ...permissionRequestMetadata(request),
      decisionReason: request.decisionReason ?? null,
      reviewerId: request.reviewerId ?? null,
      grantIds: grants.map((grant) => grant.id)
    }
  };
}

function permissionRequestMetadata(request: PermissionRequestRecord): JsonObject {
  return {
    permissionRequestId: request.id,
    status: request.status,
    toolName: request.toolName,
    callId: request.callId,
    runId: request.runId,
    traceId: request.traceId,
    agentId: listedBinding(request, "agentId") as string, // as the permission listings read them: the request's own, never Object.prototype's; one only a Proxy's traps answer: refused (PPOLL-GRANTS-c)
    sessionId: listedBinding(request, "sessionId") as string,
    userId: listedBinding(request, "userId") as string | null,
    workspaceId: listedBinding(request, "workspaceId") as string | null,
    risk: request.risk ?? null,
    permissions: request.permissions.map((permission) => permission.id),
    argumentKeys: [...request.argumentKeys],
    requestedAt: request.requestedAt
  };
}

function permissionPromptSeverity(request: PermissionRequestRecord): PersonalAgentProcessEventSeverity {
  return request.risk === "critical" || request.risk === "high" ? "warn" : "info";
}

function permissionRequestIdsForEvent(events: readonly PersonalAgentProcessEvent[], kind: string): Set<string> {
  const ids = new Set<string>();
  for (const event of events) {
    const permissionRequestId = event.kind === kind ? event.metadata?.permissionRequestId : undefined;
    if (typeof permissionRequestId === "string") {
      ids.add(permissionRequestId);
    }
  }
  return ids;
}

function grantsByRequestId(grants: readonly PermissionGrantRecord[]): Map<string, PermissionGrantRecord[]> {
  const byRequest = new Map<string, PermissionGrantRecord[]>();
  for (const grant of grants) {
    byRequest.set(grant.requestId, [...(byRequest.get(grant.requestId) ?? []), grant]);
  }
  return byRequest;
}

async function requirePersonalProcess(store: PersonalAgentProcessStore, id: string): Promise<PersonalAgentProcessRecord> {
  const record = await store.get(id);
  if (!record) {
    throw new Error(`Personal agent process not found: ${id}`);
  }
  return record;
}

function isPersonalAgentProcessRecord(value: unknown): value is PersonalAgentProcessRecord {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Partial<PersonalAgentProcessRecord>;
  return (
    typeof record.id === "string" &&
    typeof record.agentId === "string" &&
    typeof record.agentName === "string" &&
    typeof record.status === "string" &&
    typeof record.startedAt === "string" &&
    typeof record.updatedAt === "string" &&
    Array.isArray(record.sessions) &&
    Array.isArray(record.channelBindings) &&
    Array.isArray(record.events) &&
    Array.isArray(record.capabilities)
  );
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

// PPOLL-GRANTS-c: a permission event's user, workspace, session and agent are read as the
// permission listings read them. Kept at the end of the file so the lines above, which the docs cite, do not move.
import { summarizePermissionRequest } from "./permissions.js";
import { ownField } from "./own-fields.js";

/** A permission request's `agentId`, `sessionId`, `userId` or `workspaceId` as `summarizePermissionRequest` lists it (its own; `null` for no user or workspace). */
function listedBinding(request: PermissionRequestRecord, key: "agentId" | "sessionId" | "userId" | "workspaceId"): unknown {
  return ownField(summarizePermissionRequest(request), key);
}

/** The event kind a permission sync records for a request it skips (PPOLL-GRANTS-c, lead ruling 309 (10)). */
const PERMISSION_REFUSED = "permission.refused";

/**
 * Adds the event `build` makes for one synced request and returns `true`. When the permission listings refuse the request
 * (`summarizePermissionRequest` throws a `TypeError`: a user, workspace, session, agent or folded-in calls that only a
 * Proxy's traps answer, say), it adds one `permission.refused` event instead, which names the request and the reason
 * (once per request), and returns `false`, so the sync skips that request and goes on with the rest. The count of
 * `permission.refused` events is the count of refused requests. Any other error is thrown, as before.
 */
function pushSyncedEvent(events: PersonalAgentProcessEvent[], request: PermissionRequestRecord, build: () => PersonalAgentProcessEventInput): boolean {
  let input: PersonalAgentProcessEventInput;
  try {
    input = build();
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    if (!permissionRequestIdsForEvent(events, PERMISSION_REFUSED).has(request.id)) {
      events.push(createPersonalProcessEvent({
        kind: PERMISSION_REFUSED,
        severity: "warn",
        message: `Permission request ${request.id} was not synced: ${error.message}`,
        metadata: { permissionRequestId: request.id, reason: error.message }
      }));
    }
    return false;
  }
  events.push(createPersonalProcessEvent(input));
  return true;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile } from "@omega/memory/json-fault";
