import { A2AClientError, A2AHttpClient, createId, knownSecretValuesNow, maskKnownSecretSpellingsInJson,
  secretValueSpellings, secretValueSpellingsOf, type A2AClientRequestOptions, type A2AHttpClientOptions, type JsonObject, type JsonValue, type ToolDefinition, type ToolExecutionContext } from "@omega/core";
import { createRemoteA2aOAuth, type RemoteA2aOAuthConfig } from "./remote-a2a-oauth.js";
const rpcKinds = ["task_not_found", "task_not_cancelable", "push_notification_not_supported", "unsupported_operation",
  "content_type_not_supported", "invalid_agent_response", "extended_agent_card_not_configured", "extension_support_required", "version_not_supported"];
const states = "SUBMITTED WORKING INPUT_REQUIRED AUTH_REQUIRED COMPLETED FAILED CANCELED REJECTED".split(" ").map((state) => `TASK_STATE_${state}`);
type Slot = { contextId?: string; taskId?: string; state?: string; outcomeUnknown?: boolean; busy?: boolean };
const capturedHasOwn = Object.hasOwn;
const capturedPrototypeOf = Object.getPrototypeOf;
const realmObjectPrototype = Object.prototype;
/** Same intrinsic recognition as core's internal own-fields helper; null-rooted caller bases remain valid. */
function isObjectPrototype(holder: object): boolean {
  return holder === realmObjectPrototype
    || (capturedPrototypeOf(holder) === null && capturedHasOwn(holder, "isPrototypeOf") && capturedHasOwn(holder, "propertyIsEnumerable")
      && capturedHasOwn(holder, "__lookupGetter__"));
}
/** Core's field helpers are internal. Keep caller-defined fields/getters, never any realm's Object.prototype's. */
function declaredField<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined {
  for (let holder: object | null = value; holder !== null && !isObjectPrototype(holder);
    holder = capturedPrototypeOf(holder) as object | null) {
    const descriptor = Object.getOwnPropertyDescriptor(holder, key);
    if (descriptor === undefined) continue;
    if (capturedHasOwn(descriptor, "value")) return descriptor.value as T[K];
    return descriptor.get === undefined ? undefined : Reflect.apply(descriptor.get, value, []) as T[K];
  }
  return undefined;
}
const failure = (kind: string, code?: number, token?: string, mask?: (value: JsonValue) => JsonValue): never => {
  const projection = { name: "", message: `Remote A2A: ${kind}${code === undefined ? "" : ` (${code})`}.`, kind,
    ...(code !== undefined ? { code } : {}) };
  const tokenMasked = maskKnownSecretSpellingsInJson(maskKnownSecretSpellingsInJson(projection, secretValueSpellings(knownSecretValuesNow())),
    token ? secretValueSpellingsOf(token) : []);
  const masked = (mask ? mask(tokenMasked) : tokenMasked) as JsonObject;
  const { message, ...fields } = masked;
  // A numeric code is peer-controlled too: never publish a masked credential as a code field.
  if (typeof fields.code !== "number") delete fields.code;
  throw Object.assign(new Error(message as string), fields);
};
const object = (value: JsonValue | undefined): JsonObject =>
  value && typeof value === "object" && !Array.isArray(value) ? value : failure("invalid_agent_response");
function textParts(value: JsonValue | undefined): string {
  if (!Array.isArray(value)) throw failure("invalid_agent_response");
  return value.map(object).map((part) =>
    typeof part.text === "string" && Object.keys(part).every((key) => ["text", "mediaType", "metadata"].includes(key)) &&
      (part.mediaType === undefined || part.mediaType === "text/plain") ? part.text : failure("invalid_agent_response")
  ).join("\n");
}
const messageText = (value: JsonObject): string =>
  value.role === "ROLE_AGENT" && typeof value.messageId === "string" && value.messageId
    ? textParts(value.parts) : failure("invalid_agent_response");
const stoppedStates = new Set(["COMPLETED", "FAILED", "CANCELED", "REJECTED", "INPUT_REQUIRED", "AUTH_REQUIRED"].map((state) => `TASK_STATE_${state}`));

/** Buffer text-only artifacts until a terminal/interrupted state; never expose partial model output. */
async function streamedResult(client: A2AHttpClient, params: JsonObject, options: A2AClientRequestOptions, onFrame: () => void): Promise<JsonObject> {
  let current: JsonObject | undefined;
  const artifacts = new Map<string, string>();
  for await (const result of client.streamV1("SendStreamingMessage", {
    ...params, configuration: { ...object(params.configuration), returnImmediately: false }
  }, options)) {
    onFrame();
    if (result.message !== undefined) return { message: result.message };
    if (result.task !== undefined) {
      current = { ...object(result.task) };
      for (const item of (current.artifacts ?? []) as JsonValue[]) {
        const artifact = object(item);
        artifacts.set(artifact.artifactId as string, textParts(artifact.parts));
      }
    }
    if (!current) throw failure("invalid_agent_response");
    if (result.statusUpdate !== undefined) {
      const update = object(result.statusUpdate);
      Object.defineProperty(current, "status", Object.assign(Object.create(null), {
        value: declaredField(update, "status"), writable: true, enumerable: true, configurable: true
      }));
    }
    if (result.artifactUpdate !== undefined) {
      const update = object(result.artifactUpdate);
      const artifact = object(update.artifact);
      const id = artifact.artifactId as string;
      if (update.append && !artifacts.has(id)) throw failure("invalid_agent_response");
      const text = textParts(artifact.parts);
      artifacts.set(id, update.append ? artifacts.get(id)! + text : text);
    }
    if (stoppedStates.has(object(declaredField(current, "status")).state as string)) return { task: {
      ...current, artifacts: [...artifacts].map(([artifactId, text]) => ({ artifactId, parts: [{ text }] }))
    } };
  }
  throw failure("invalid_agent_response");
}

/** Host admission may never settle; ending a turn must release its session without starting transport later. */
async function admitBeforeAbort(admit: () => void | Promise<void>, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (!signal) { await admit(); return; }
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error("Remote A2A: transport_error."));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    await Promise.race([aborted, Promise.resolve().then(() => { signal.throwIfAborted(); return admit(); })]);
    signal.throwIfAborted();
  } finally { signal.removeEventListener("abort", onAbort); }
}

/** Host-owned, text-only remote agent tool; retain this instance for conversation continuation and cached discovery. */
export function createRemoteA2aTool(config: Pick<A2AHttpClientOptions, "agentCardUrl" | "timeoutMs" | "maxResponseBytes" | "cardCacheTtlMs"> & {
  name: string;
  origin: string;
  /** Opt in to final-only streaming; a card with streaming:false uses SendMessage instead. Default false. */
  stream?: boolean;
  /** Mutually exclusive host-owned auth modes; neither is part of the tool input schema. */
  auth?: { bearerTokenEnv: string; oauth2ClientCredentials?: never } |
    { bearerTokenEnv?: never; oauth2ClientCredentials: RemoteA2aOAuthConfig };
}, deps: {
  fetch?: typeof fetch;
  env?: Readonly<Record<string, string | undefined>>;
  admitHeldValue?: (value: string) => void | Promise<void>;
} = {}): ToolDefinition {
  const session = createRemoteA2aSession(config, deps);
  return {
    name: config.name, description: "Send text to a remote A2A agent, or get the current remote task. Get again to poll pending work.",
    annotations: { openWorld: true, readOnly: false, risk: "high", approval: { mode: "always" } },
    inputSchema: { type: "object", oneOf: [
      { properties: { operation: { const: "send" }, text: { type: "string", minLength: 1 } }, required: ["operation", "text"], additionalProperties: false },
      { properties: { operation: { const: "get" } }, required: ["operation"], additionalProperties: false }
    ] },
    execute: ({ callId: _callId, ...input }, context) => session(input, context) // Reserved registry metadata, not A2A input.
  };
}

/** Shared host-only text session; the tool and member runner use the same validation and error mapping. */
export function createRemoteA2aSession(
  config: Parameters<typeof createRemoteA2aTool>[0],
  deps: Parameters<typeof createRemoteA2aTool>[1] = {}
): (input: JsonObject, context: Pick<ToolExecutionContext, "agent" | "sessionId" | "orgId" | "userId" | "workspaceId" | "signal" | "deadlineAtMs">) => Promise<JsonObject> {
  const slots = new Map<string, Slot>();
  const oauth = config.auth?.oauth2ClientCredentials ? createRemoteA2aOAuth(config.auth.oauth2ClientCredentials, {
    ...deps, origin: config.origin, maxResponseBytes: config.maxResponseBytes ?? 1_048_576
  }) : undefined;
  const client = new A2AHttpClient({ ...config, endpointUrl: config.origin, ...(oauth ? { fetch: oauth.fetch } : deps.fetch ? { fetch: deps.fetch } : {}),
    timeoutMs: config.timeoutMs ?? 10_000, maxResponseBytes: config.maxResponseBytes ?? 1_048_576 });
  return async (input, context) => {
      let token: string | undefined;
      const fail = (kind: string, code?: number): never => failure(kind, code, token, oauth?.mask);
      // Resolve the local bearer before validation; local bearer masking has no length floor.
      // Admission still follows validation and slot acquisition, so invalid calls cannot start transport.
      try {
        if (config.auth?.bearerTokenEnv !== undefined) token = deps.env?.[config.auth.bearerTokenEnv]?.trim();
      } catch { throw fail("[redacted]"); }
      const sending = input.operation === "send";
      if ((!sending && input.operation !== "get") || (sending && (typeof input.text !== "string" || !input.text)) ||
        Object.keys(input).some((key) => !["operation", ...(sending ? ["text"] : [])].includes(key))) throw fail("invalid_input");
      let key: string;
      // Snapshot tenant getters once; malformed identities and accessor errors must never reach the slot map.
      try {
        const tenantIds = [declaredField(context, "orgId"), declaredField(context, "userId"), declaredField(context, "workspaceId")];
        if (tenantIds.some((id) => id !== undefined && typeof id !== "string")) throw new TypeError("Invalid tenant identity");
        key = JSON.stringify([config.name, ...tenantIds, context.agent.id, context.sessionId]);
      } catch { throw fail("invalid_input"); }
      if (!slots.has(key) && (!sending || slots.size >= 64)) throw fail(sending ? "slot_limit" : "no_task");
      const slot: Slot = slots.get(key) ?? {};
      if (slot.busy) throw fail("overlap");
      if (sending && slot.outcomeUnknown) throw fail("outcome_unknown");
      if (sending && ["TASK_STATE_SUBMITTED", "TASK_STATE_WORKING"].includes(slot.state ?? "")) throw fail("task_pending");
      if (!sending && !slot.taskId) throw fail("no_task");
      slots.set(key, Object.assign(slot, { busy: true }));
      let received = false;
      const rpcId = createId("a2a_rpc");
      const operation = oauth?.trackRpc(rpcId);
      try {
        if (oauth && config.auth?.bearerTokenEnv !== undefined) throw fail("credential_unavailable");
        if (config.auth && !oauth) {
          try {
            if (!token?.trim() || !deps.admitHeldValue) throw failure("credential_unavailable");
            await admitBeforeAbort(() => deps.admitHeldValue!(token!), context.signal);
          } catch { throw failure("credential_unavailable"); }
        }
        const startedAt = Date.now();
        const timeoutMs = Math.min(config.timeoutMs ?? 10_000, (context.deadlineAtMs ?? Infinity) - startedAt);
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw failure("deadline_exceeded");
        const options: A2AClientRequestOptions = { timeoutMs, rpcId, ...(context.signal ? { signal: context.signal } : {}),
          headers: token ? { Authorization: `Bearer ${token}` } : {} };
        const params: JsonObject = sending ? { message: { messageId: createId("a2a_msg"), role: "ROLE_USER", parts: [{ text: input.text! }],
          ...(slot.contextId ? { contextId: slot.contextId } : {}) }, configuration: { returnImmediately: true, acceptedOutputModes: ["text/plain"] } }
          : { id: slot.taskId!, historyLength: 0 };
        let raw: JsonValue;
        if (sending && config.stream === true) {
          try { raw = await streamedResult(client, params, options, () => { received = true; }); }
          catch (error) {
            if (!(error instanceof A2AClientError) || error.details.requestSent !== false || error.message !== "A2A v1 streaming not supported.") throw error;
            // No streaming POST was sent; use the same cached card and remaining operation deadline.
            const remaining = timeoutMs - (Date.now() - startedAt);
            if (remaining <= 0) throw failure("deadline_exceeded");
            raw = await client.requestV1("SendMessage", params, { ...options, timeoutMs: remaining });
          }
        } else raw = await client.requestV1(sending ? "SendMessage" : "GetTask", params, options);
        received = true;
        const result = object(raw);
        if (sending && (result.task !== undefined) === (result.message !== undefined)) throw failure("invalid_agent_response");
        const direct = sending && result.message !== undefined;
        const value = sending ? object(direct ? result.message : result.task) : result;
        const state = direct ? "MESSAGE" : object(declaredField(value, "status")).state;
        if (typeof value.contextId !== "string" || !value.contextId || (slot.contextId && value.contextId !== slot.contextId) ||
          (!direct && (typeof value.id !== "string" || !value.id || !states.includes(state as string))) ||
          (!sending && value.id !== slot.taskId)) throw failure("invalid_agent_response");
        const requiresAction = ["TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED"].includes(state as string);
        if (value.artifacts !== undefined && !Array.isArray(value.artifacts)) throw failure("invalid_agent_response");
        const text = direct ? messageText(value) : (value.artifacts ?? []).map((item) => textParts(object(item).parts)).join("\n");
        const statusMessage = !direct && requiresAction ? object(declaredField(value, "status")).message : undefined;
        const output = { state, completed: direct || state === "TASK_STATE_COMPLETED", requiresAction,
          text: [text, ...(statusMessage !== undefined ? [messageText(object(statusMessage))] : [])].filter(Boolean).join("\n") } as JsonObject;
        const masked = maskKnownSecretSpellingsInJson(maskKnownSecretSpellingsInJson(output, secretValueSpellings(knownSecretValuesNow())),
          token ? secretValueSpellingsOf(token) : []);
        Object.assign(slot, { contextId: value.contextId, taskId: direct ? undefined : value.id, state });
        // Masking an object yields an object; the helpers are typed JsonValue.
        return (oauth ? oauth.mask(masked) : masked) as JsonObject;
      } catch (error) {
        const rpc = error instanceof A2AClientError ? error.details.response?.error?.code : undefined;
        const rejected = error instanceof A2AClientError && [401, 403].includes(declaredField(error.details, "status") ?? 0);
        const preparationFailure = oauth?.failureKind(error);
        // Core's requestSent includes OAuth preparation; its deadline error can replace the adapter error.
        const dispatched = operation ? operation.dispatched : error instanceof A2AClientError && error.details.requestSent;
        if (sending && (received || (dispatched && rpc === undefined && !rejected))) slot.outcomeUnknown = true;
        if (preparationFailure) throw fail(preparationFailure);
        if (!(error instanceof A2AClientError)) throw fail(
          error instanceof Error && "kind" in error && typeof error.kind === "string" ? error.kind : "invalid_agent_response");
        const status = declaredField(error.details, "status") ?? 0;
        const kind = rpc !== undefined ? rpcKinds[-32001 - rpc] ?? "unknown_rpc_error" : [401, 403].includes(status) ? "authentication_error"
          : status >= 400 ? "http_error" : error.message === "A2A v1 transport error." || error.message.includes("timed out") ? "transport_error" : "invalid_agent_response";
        // Only a known A2A error code is reported: any other numeric code is peer-controlled (it can echo a numeric
        // credential) and numbers are not masked, so it is withheld from both the message and the fields.
        throw fail(kind, rpc !== undefined && rpcKinds[-32001 - rpc] !== undefined ? rpc : undefined);
      } finally { operation?.finish(); slot.busy = false; }
  };
}
