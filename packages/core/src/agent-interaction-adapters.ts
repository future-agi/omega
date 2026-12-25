import {
  agentReference,
  createAgentEndpoint,
  createAgentInteractionEvent,
  createAgentMessage,
  createAgentTask,
  type AgentEndpoint,
  type AgentInteractionEvent,
  type AgentMessage,
  type AgentMessageIntent,
  type AgentReference,
  type AgentTask,
  type AgentTaskStatus,
  type InteractionTrace
} from "./agent-communication.js";
import { createId, nowIso } from "./id.js";
import type { RealtimeEvent, RealtimeTransportDescriptor } from "./realtime.js";
import type { AgentSpec, ContentPart, JsonObject, JsonValue, Modality } from "./types.js";

export interface A2AAgentCardMappingOptions {
  readonly id?: string;
  readonly agentId?: string;
  readonly cardUrl?: string;
  readonly trustDomain?: string;
  readonly policyRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface A2AMessageMappingOptions {
  readonly local: AgentReference | AgentEndpoint;
  readonly remote: AgentReference | AgentEndpoint;
  readonly conversationId?: string;
  readonly taskId?: string;
  readonly intent?: AgentMessageIntent;
  readonly metadata?: JsonObject;
}

export interface A2ATaskMappingOptions {
  readonly local: AgentReference | AgentEndpoint;
  readonly remote: AgentReference | AgentEndpoint;
  readonly objective?: string;
  readonly metadata?: JsonObject;
}

export interface A2ATaskTraceMappingOptions extends A2ATaskMappingOptions {
  readonly endpoint?: AgentEndpoint;
  readonly traceId?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
}

export interface RealtimeEndpointMappingOptions {
  readonly id?: string;
  readonly agentId?: string;
  readonly agent?: AgentSpec;
  readonly trustDomain?: string;
  readonly policyRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface RealtimeEventMappingOptions {
  readonly sessionEndpoint: AgentReference | AgentEndpoint;
  readonly agentEndpoint: AgentReference | AgentEndpoint;
  readonly traceId?: string;
  readonly metadata?: JsonObject;
}

export function createAgentEndpointFromA2aAgentCard(card: JsonObject, options: A2AAgentCardMappingOptions = {}): AgentEndpoint {
  const name = optionalString(card.name) ?? optionalString(card.title) ?? optionalString(card.id) ?? "A2A Agent";
  const serviceUrl = optionalString(card.url) ?? optionalString(card.endpoint) ?? optionalString(card.serviceEndpoint) ?? options.cardUrl;
  const agentId = options.agentId ?? slugId(optionalString(card.id) ?? name);
  const capabilities = uniqueStrings([
    ...capabilitiesFromA2aCard(card),
    ...stringList(card.capabilityIds),
    ...stringList(card.tags)
  ]);
  const modalities = uniqueModalities([
    ...modalitiesFromA2aModes(card.defaultInputModes),
    ...modalitiesFromA2aModes(card.defaultOutputModes),
    ...modalitiesFromA2aModes(card.inputModes),
    ...modalitiesFromA2aModes(card.outputModes),
    ...modalitiesFromA2aSkills(card.skills)
  ]);
  const transports = uniqueStrings([
    "a2a",
    ...stringList(card.transport),
    ...stringList(card.transports),
    ...stringList(card.preferredTransport),
    ...(serviceUrl !== undefined ? [transportFromUrl(serviceUrl)] : [])
  ]);
  const authScopes = uniqueStrings([
    ...authScopesFromA2aSecurity(card.security),
    ...authScopesFromA2aSecuritySchemes(card.securitySchemes),
    ...authScopesFromA2aSecuritySchemes(card.authentication)
  ]);

  return createAgentEndpoint({
    id: options.id ?? `a2a:${agentId}`,
    kind: "remote_agent",
    agentId,
    name,
    ...(options.trustDomain !== undefined ? { trustDomain: options.trustDomain } : {}),
    ...(modalities.length > 0 ? { modalities } : {}),
    ...(capabilities.length > 0 ? { capabilities } : {}),
    transports,
    ...(authScopes.length > 0 ? { authScopes } : {}),
    ...(options.policyRefs !== undefined ? { policyRefs: [...options.policyRefs] } : {}),
    metadata: compactJson({
      protocol: "a2a",
      cardUrl: options.cardUrl,
      serviceUrl,
      version: optionalString(card.version),
      protocolVersion: optionalString(card.protocolVersion),
      description: optionalString(card.description),
      provider: objectOrString(card.provider),
      ...(options.metadata ?? {})
    })
  });
}

export function createAgentMessageFromA2aMessage(message: JsonObject, options: A2AMessageMappingOptions): AgentMessage {
  const role = optionalString(message.role);
  const from = role === "agent" || role === "assistant" ? options.remote : options.local;
  const to = role === "agent" || role === "assistant" ? options.local : options.remote;
  const taskId = options.taskId ?? optionalString(message.taskId);
  const conversationId = options.conversationId ?? optionalString(message.contextId) ?? optionalString(message.conversationId);
  const content = a2aPartsToContent(message.parts, message);

  return createAgentMessage({
    id: optionalString(message.messageId) ?? optionalString(message.id) ?? createId("msg_a2a"),
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    from,
    to,
    intent: options.intent ?? a2aMessageIntent(message),
    content,
    ...(a2aArtifactRefs(message).length > 0 ? { artifactRefs: a2aArtifactRefs(message) } : {}),
    ...(a2aTraceRefs(message).length > 0 ? { traceRefs: a2aTraceRefs(message) } : {}),
    timestamp: optionalString(message.timestamp) ?? optionalString(message.createdAt) ?? nowIso(),
    metadata: compactJson({
      protocol: "a2a",
      role,
      kind: optionalString(message.kind),
      ...(objectValue(message.metadata) ?? {}),
      ...(options.metadata ?? {})
    })
  });
}

export function createAgentTaskFromA2aTask(task: JsonObject, options: A2ATaskMappingOptions): AgentTask {
  const status = a2aTaskStatus(task);
  const taskId = optionalString(task.id) ?? optionalString(task.taskId) ?? createId("task_a2a");
  const history = arrayValue(task.history);
  const latestMessage = history.map(objectValue).filter((item): item is JsonObject => item !== undefined).at(-1);
  return createAgentTask({
    id: taskId,
    from: options.local,
    to: options.remote,
    objective: options.objective ?? a2aTaskObjective(task, latestMessage),
    status,
    expectedEvidence: ["a2a.task.status", "a2a.message.parts", "a2a.artifacts"],
    metadata: compactJson({
      protocol: "a2a",
      contextId: optionalString(task.contextId),
      state: a2aTaskState(task),
      artifactCount: arrayValue(task.artifacts).length,
      historyCount: history.length,
      ...(objectValue(task.metadata) ?? {}),
      ...(options.metadata ?? {})
    })
  });
}

export function createInteractionTraceFromA2aTask(task: JsonObject, options: A2ATaskTraceMappingOptions): InteractionTrace {
  const taskRecord = createAgentTaskFromA2aTask(task, options);
  const endpoint = options.endpoint;
  const events: AgentInteractionEvent[] = [
    createAgentInteractionEvent("agent.task.delegated", {
      id: `${taskRecord.id}:delegated`,
      task: taskRecord,
      metadata: { protocol: "a2a" }
    })
  ];
  let lastPeerText: string | undefined;
  for (const item of arrayValue(task.history)) {
    const message = objectValue(item);
    if (message === undefined) {
      continue;
    }
    const mapped = createAgentMessageFromA2aMessage(message, {
      local: options.local,
      remote: options.remote,
      taskId: taskRecord.id,
      ...(optionalString(task.contextId) !== undefined ? { conversationId: optionalString(task.contextId)! } : {}),
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
    });
    if (mapped.from.id === agentReference(options.remote).id) lastPeerText = plainMessageText(mapped.content);
    events.push(createAgentInteractionEvent("agent.message.sent", { message: mapped, metadata: { protocol: "a2a" } }));
  }
  // A peer may answer in `artifacts` rather than in a `history` message. Each artifact with parts
  // becomes a message from the remote agent, after the history, so the reply is in the trace; one
  // whose text repeats the peer's last history message is that reply again and is left out.
  arrayValue(task.artifacts).forEach((item, index) => {
    const artifact = objectValue(item);
    if (artifact === undefined || arrayValue(artifact.parts).length === 0) {
      return;
    }
    if (lastPeerText !== undefined && lastPeerText !== "" && plainMessageText(a2aPartsToContent(artifact.parts, artifact)) === lastPeerText) {
      return;
    }
    const artifactId = optionalString(artifact.artifactId) ?? optionalString(artifact.id);
    events.push(createAgentInteractionEvent("agent.message.sent", {
      message: createAgentMessageFromA2aMessage({
        messageId: `${taskRecord.id}:artifact:${artifactId ?? String(index)}`,
        role: "agent",
        parts: artifact.parts!,
        metadata: compactJson({ source: "artifact", artifactId, name: optionalString(artifact.name) })
      }, {
        local: options.local,
        remote: options.remote,
        taskId: taskRecord.id,
        ...(optionalString(task.contextId) !== undefined ? { conversationId: optionalString(task.contextId)! } : {}),
        ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
      }),
      metadata: { protocol: "a2a", source: "artifact" }
    }));
  });
  const terminal = taskRecord.status === "succeeded" || taskRecord.status === "failed" || taskRecord.status === "cancelled" || taskRecord.status === "timed_out";
  if (terminal) {
    events.push(createAgentInteractionEvent("agent.task.completed", {
      id: `${taskRecord.id}:completed`,
      task: {
        ...taskRecord,
        status: taskRecord.status,
        updatedAt: nowIso()
      },
      metadata: { protocol: "a2a" }
    }));
  }

  return {
    id: options.traceId ?? createId("interaction_trace_a2a"),
    ...(optionalString(task.contextId) !== undefined ? { conversationId: optionalString(task.contextId)! } : {}),
    taskId: taskRecord.id,
    endpoints: uniqueEndpoints([endpoint, referenceEndpoint(options.local), referenceEndpoint(options.remote)]),
    events,
    startedAt: options.startedAt ?? events[0]?.timestamp ?? nowIso(),
    ...(options.endedAt !== undefined || terminal ? { endedAt: options.endedAt ?? nowIso() } : {}),
    metadata: compactJson({
      protocol: "a2a",
      sourceTaskId: optionalString(task.id) ?? optionalString(task.taskId),
      ...(options.metadata ?? {})
    })
  };
}

export function createAgentEndpointFromRealtimeTransport(
  transport: RealtimeTransportDescriptor,
  options: RealtimeEndpointMappingOptions = {}
): AgentEndpoint {
  const agentId = options.agentId ?? options.agent?.id ?? slugId(transport.id);
  return createAgentEndpoint({
    id: options.id ?? `realtime:${transport.id}:${agentId}`,
    kind: options.agent !== undefined ? "agent" : "remote_agent",
    agentId,
    name: options.agent?.name ?? transport.name,
    ...(options.trustDomain !== undefined ? { trustDomain: options.trustDomain } : {}),
    modalities: realtimeTransportModalities(transport),
    capabilities: realtimeTransportCapabilities(transport),
    transports: uniqueStrings([transport.provider, ...transport.protocols]),
    ...(options.policyRefs !== undefined ? { policyRefs: [...options.policyRefs] } : {}),
    metadata: compactJson({
      protocol: "omega.realtime",
      transportId: transport.id,
      provider: transport.provider,
      runtimes: [...transport.runtimes],
      requiredEnv: [...(transport.requiredEnv ?? [])],
      ...(transport.metadata ?? {}),
      ...(options.metadata ?? {})
    })
  });
}

export function createAgentMessageFromRealtimeEvent(event: RealtimeEvent, options: RealtimeEventMappingOptions): AgentMessage | undefined {
  if (event.kind === "realtime.session.started" || event.kind === "realtime.session.closed") {
    return undefined;
  }
  const isAgentOutput = event.kind === "realtime.response.started" ||
    event.kind === "realtime.response.completed" ||
    event.kind === "realtime.response.cancelled" ||
    event.kind === "realtime.response.failed";
  const from = isAgentOutput ? options.agentEndpoint : options.sessionEndpoint;
  const to = isAgentOutput ? options.sessionEndpoint : options.agentEndpoint;
  const turnId = optionalString(event.data.turnId);
  return createAgentMessage({
    id: `msg:${event.id}`,
    conversationId: event.sessionId,
    ...(turnId !== undefined ? { taskId: turnId } : {}),
    from,
    to,
    intent: realtimeMessageIntent(event),
    content: realtimeEventContent(event),
    ...(options.traceId !== undefined ? { traceRefs: [options.traceId] } : {}),
    timestamp: event.timestamp,
    metadata: compactJson({
      protocol: "omega.realtime",
      realtimeEventId: event.id,
      realtimeKind: event.kind,
      sessionId: event.sessionId,
      ...(options.metadata ?? {})
    })
  });
}

export function createInteractionTraceFromRealtimeEvents(
  events: readonly RealtimeEvent[],
  options: RealtimeEventMappingOptions & { readonly endpoints?: readonly AgentEndpoint[]; readonly traceId?: string }
): InteractionTrace {
  const sorted = [...events].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const messages = sorted.flatMap((event) => {
    const message = createAgentMessageFromRealtimeEvent(event, options);
    return message === undefined ? [] : [message];
  });
  return {
    id: options.traceId ?? createId("interaction_trace_realtime"),
    ...(sorted[0]?.sessionId !== undefined ? { conversationId: sorted[0].sessionId } : {}),
    endpoints: uniqueEndpoints([
      ...(options.endpoints ?? []),
      referenceEndpoint(options.sessionEndpoint),
      referenceEndpoint(options.agentEndpoint)
    ]),
    events: messages.map((message) => createAgentInteractionEvent("agent.message.sent", {
      message,
      metadata: { protocol: "omega.realtime" }
    })),
    startedAt: sorted[0]?.timestamp ?? nowIso(),
    ...(sorted.some((event) => event.kind === "realtime.session.closed") ? { endedAt: sorted.at(-1)?.timestamp ?? nowIso() } : {}),
    metadata: compactJson({
      protocol: "omega.realtime",
      eventCount: sorted.length,
      messageCount: messages.length,
      ...(options.metadata ?? {})
    })
  };
}

function a2aMessageIntent(message: JsonObject): AgentMessageIntent {
  const metadata = objectValue(message.metadata);
  const explicit = optionalString(metadata?.intent) ?? optionalString(message.intent);
  if (isAgentMessageIntent(explicit)) {
    return explicit;
  }
  const role = optionalString(message.role);
  if (role === "agent" || role === "assistant") {
    return "response";
  }
  return optionalString(message.taskId) !== undefined ? "delegation" : "request";
}

function realtimeMessageIntent(event: RealtimeEvent): AgentMessageIntent {
  if (event.kind === "realtime.response.interrupted") {
    return "status";
  }
  if (event.kind === "realtime.input.appended" || event.kind === "realtime.turn.committed") {
    return "request";
  }
  if (event.kind === "realtime.response.cancelled" || event.kind === "realtime.response.failed") {
    return "status";
  }
  return "response";
}

function a2aTaskStatus(task: JsonObject): AgentTaskStatus {
  const state = a2aTaskState(task);
  switch (state) {
    case "submitted":
      return "proposed";
    case "working":
    case "running":
      return "running";
    case "input-required":
    case "input_required":
    case "auth-required":
      return "waiting";
    case "completed":
    case "succeeded":
      return "succeeded";
    case "canceled":
    case "cancelled":
      return "cancelled";
    case "failed":
    case "rejected":
      return "failed";
    case "timed_out":
    case "timed-out":
      return "timed_out";
    default:
      return "accepted";
  }
}

function a2aTaskState(task: JsonObject): string | undefined {
  const status = objectValue(task.status);
  return optionalString(status?.state) ?? optionalString(task.state) ?? optionalString(task.status);
}

function a2aTaskObjective(task: JsonObject, latestMessage: JsonObject | undefined): string {
  const metadata = objectValue(task.metadata);
  return optionalString(metadata?.objective) ??
    optionalString(task.objective) ??
    optionalString(task.description) ??
    summarizeA2aContent(latestMessage) ??
    "Complete remote A2A task.";
}

/** The text of a message's content: a string as is, or its text parts joined by line breaks. */
function plainMessageText(content: AgentMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content);
  return (content as readonly unknown[])
    .map((part) => {
      const value = part as { readonly type?: unknown; readonly text?: unknown } | null;
      return value !== null && typeof value === "object" && value.type === "text" && typeof value.text === "string" ? value.text : "";
    })
    .filter((text) => text !== "")
    .join("\n");
}

function a2aPartsToContent(partsValue: JsonValue | undefined, message: JsonObject): string | readonly ContentPart[] {
  const parts = arrayValue(partsValue)
    .map(objectValue)
    .filter((item): item is JsonObject => item !== undefined)
    .flatMap(a2aPartToContentPart);
  if (parts.length > 0) {
    return parts;
  }
  const content = message.content;
  if (typeof content === "string") {
    return content;
  }
  return JSON.stringify(content ?? message);
}

function a2aPartToContentPart(part: JsonObject): ContentPart[] {
  const kind = optionalString(part.kind) ?? optionalString(part.type);
  const fileLike = kind === "file" ||
    kind === "FilePart" ||
    part.file !== undefined ||
    part.url !== undefined ||
    part.uri !== undefined ||
    part.raw !== undefined ||
    part.mediaType !== undefined;
  if (kind === "text" || kind === "TextPart" || part.text !== undefined) {
    return [{
      type: "text",
      text: optionalString(part.text) ?? "",
      metadata: compactJson({ protocolPartKind: kind, ...(objectValue(part.metadata) ?? {}) })
    }];
  }
  if (kind === "data" || kind === "DataPart" || (part.data !== undefined && !fileLike)) {
    const data = part.data ?? null;
    return [{
      type: "event",
      name: "a2a.data",
      payload: isObject(data) ? data : { value: data },
      metadata: compactJson({ protocolPartKind: kind, ...(objectValue(part.metadata) ?? {}) })
    }];
  }
  const file = objectValue(part.file);
  if (
    fileLike ||
    file !== undefined
  ) {
    const source = file ?? part;
    const mimeType = optionalString(source.mimeType) ?? optionalString(source.mime_type) ?? optionalString(source.mediaType);
    const url = optionalString(source.uri) ?? optionalString(source.url);
    const data = optionalString(source.bytes) ?? optionalString(source.raw) ?? optionalString(source.data);
    return [{
      type: modalityFromMime(mimeType) ?? "file",
      ...(url !== undefined ? { url } : {}),
      ...(data !== undefined ? { data } : {}),
      ...(mimeType !== undefined ? { mimeType } : {}),
      metadata: compactJson({
        protocolPartKind: kind,
        name: optionalString(source.name),
        ...(objectValue(part.metadata) ?? {})
      })
    } as ContentPart];
  }
  return [{
    type: "event",
    name: "a2a.part",
    payload: part,
    metadata: compactJson({ protocolPartKind: kind })
  }];
}

function realtimeEventContent(event: RealtimeEvent): string | readonly ContentPart[] {
  if (event.kind === "realtime.input.appended") {
    const part = objectValue(event.data.part);
    if (part !== undefined && isContentPartLike(part)) {
      return [part as unknown as ContentPart];
    }
  }
  if (event.kind === "realtime.response.completed") {
    const output = event.data.output;
    if (typeof output === "string") {
      return output;
    }
  }
  return [{
    type: "event",
    name: event.kind,
    payload: event.data
  }];
}

function summarizeA2aContent(message: JsonObject | undefined): string | undefined {
  if (message === undefined) {
    return undefined;
  }
  const content = a2aPartsToContent(message.parts, message);
  if (typeof content === "string") {
    return textStart(content, 240);
  }
  const text = content.find((part) => part.type === "text") as { readonly text?: string } | undefined;
  return text?.text === undefined ? undefined : textStart(text.text, 240);
}

function a2aArtifactRefs(message: JsonObject): string[] {
  return uniqueStrings([
    ...stringList(message.artifactIds),
    ...arrayValue(message.artifacts)
      .map(objectValue)
      .map((item) => optionalString(item?.id) ?? optionalString(item?.artifactId))
      .filter((item): item is string => item !== undefined)
  ]);
}

function a2aTraceRefs(message: JsonObject): string[] {
  const metadata = objectValue(message.metadata);
  return uniqueStrings([
    ...stringList(message.traceRefs),
    ...stringList(metadata?.traceRefs),
    ...stringList(metadata?.traceId)
  ]);
}

function capabilitiesFromA2aCard(card: JsonObject): string[] {
  const values: string[] = [];
  const capabilities = objectValue(card.capabilities);
  if (capabilities !== undefined) {
    for (const [key, value] of Object.entries(capabilities)) {
      if (value === true) {
        values.push(key);
      }
    }
  }
  for (const skill of arrayValue(card.skills)) {
    const item = objectValue(skill);
    if (item === undefined) {
      continue;
    }
    values.push(optionalString(item.id) ?? optionalString(item.name) ?? "");
    values.push(...stringList(item.tags));
  }
  return uniqueStrings(values);
}

function modalitiesFromA2aSkills(value: JsonValue | undefined): Modality[] {
  return uniqueModalities(arrayValue(value)
    .map(objectValue)
    .flatMap((skill) => skill === undefined ? [] : [
      ...modalitiesFromA2aModes(skill.inputModes),
      ...modalitiesFromA2aModes(skill.outputModes),
      ...modalitiesFromA2aModes(skill.examples)
    ]));
}

function modalitiesFromA2aModes(value: JsonValue | undefined): Modality[] {
  return uniqueModalities(stringList(value).flatMap(modalityFromString));
}

function modalityFromString(value: string): Modality[] {
  const normalized = value.toLowerCase();
  if (normalized.includes("text")) {
    return ["text"];
  }
  if (normalized.includes("image")) {
    return ["image"];
  }
  if (normalized.includes("audio") || normalized.includes("voice")) {
    return ["audio"];
  }
  if (normalized.includes("video")) {
    return ["video"];
  }
  if (normalized.includes("data") || normalized.includes("json") || normalized.includes("form")) {
    return ["event"];
  }
  if (normalized.includes("file") || normalized.includes("artifact") || normalized.includes("pdf") || normalized.startsWith("application/")) {
    return ["file"];
  }
  return [];
}

function realtimeTransportModalities(transport: RealtimeTransportDescriptor): Modality[] {
  const capabilities = transport.capabilities;
  return uniqueModalities([
    ...(capabilities.text ? ["text" as const] : []),
    ...(capabilities.audio ? ["audio" as const] : []),
    ...(capabilities.video ? ["video" as const] : []),
    ...(capabilities.data ? ["event" as const] : [])
  ]);
}

function realtimeTransportCapabilities(transport: RealtimeTransportDescriptor): string[] {
  return uniqueStrings(Object.entries(transport.capabilities)
    .filter(([, enabled]) => enabled)
    .map(([key]) => key));
}

function authScopesFromA2aSecurity(value: JsonValue | undefined): string[] {
  return arrayValue(value).flatMap((item) => {
    const entry = objectValue(item);
    return entry === undefined ? [] : Object.keys(entry);
  });
}

function authScopesFromA2aSecuritySchemes(value: JsonValue | undefined): string[] {
  const schemes = objectValue(value);
  if (schemes === undefined) {
    return [];
  }
  return uniqueStrings(Object.entries(schemes).flatMap(([key, scheme]) => {
    const item = objectValue(scheme);
    return [key, ...stringList(item?.scopes)];
  }));
}

function isAgentMessageIntent(value: string | undefined): value is AgentMessageIntent {
  return value === "request" ||
    value === "response" ||
    value === "handoff" ||
    value === "delegation" ||
    value === "status" ||
    value === "approval" ||
    value === "context" ||
    value === "negotiation" ||
    value === "event";
}

function modalityFromMime(mimeType: string | undefined): "image" | "audio" | "video" | "file" | undefined {
  if (mimeType === undefined) {
    return undefined;
  }
  if (mimeType.startsWith("image/")) {
    return "image";
  }
  if (mimeType.startsWith("audio/")) {
    return "audio";
  }
  if (mimeType.startsWith("video/")) {
    return "video";
  }
  return "file";
}

function referenceEndpoint(ref: AgentReference | AgentEndpoint | undefined): AgentEndpoint | undefined {
  if (ref === undefined) {
    return undefined;
  }
  const normalized = agentReference(ref);
  return createAgentEndpoint({
    id: normalized.id,
    kind: normalized.kind ?? "remote_agent",
    ...(normalized.agentId !== undefined ? { agentId: normalized.agentId } : {}),
    ...(normalized.name !== undefined ? { name: normalized.name } : {})
  });
}

function uniqueEndpoints(values: readonly (AgentEndpoint | undefined)[]): AgentEndpoint[] {
  const byId = new Map<string, AgentEndpoint>();
  for (const value of values) {
    if (value !== undefined && !byId.has(value.id)) {
      byId.set(value.id, value);
    }
  }
  return [...byId.values()];
}

function transportFromUrl(url: string): string {
  try {
    const protocol = new URL(url).protocol.replace(":", "");
    return protocol || "http";
  } catch {
    return "http";
  }
}

function slugId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "remote-agent";
}

function objectOrString(value: JsonValue | undefined): JsonValue | undefined {
  if (typeof value === "string" || isObject(value)) {
    return value;
  }
  return undefined;
}

function optionalString(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function stringList(value: JsonValue | undefined): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
  }
  return [];
}

function arrayValue(value: JsonValue | undefined): JsonValue[] {
  return Array.isArray(value) ? value : [];
}

function objectValue(value: JsonValue | undefined): JsonObject | undefined {
  return isObject(value) ? value : undefined;
}

function isObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isContentPartLike(value: JsonObject): boolean {
  return typeof value.type === "string";
}

function compactJson(value: Record<string, JsonValue | undefined>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function uniqueStrings(values: readonly (string | undefined)[]): string[] {
  return Array.from(new Set(values.map((value) => value?.trim() ?? "").filter(Boolean)));
}

function uniqueModalities(values: readonly Modality[]): Modality[] {
  return Array.from(new Set(values));
}
import { textStart } from "./society-text-cut.js";
