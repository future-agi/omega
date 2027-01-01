import type { JsonObject, JsonValue, Message, ModelRequest } from "./types.js";
import { ownField, regExpTest } from "./own-fields.js";
import { modelProviderHttpError } from "./model-provider-http-error.js";
import { isPromptCacheHintOrigin } from "./provider-secret-mask.js";

/**
 * Move only newly assembled, protected cache-hint origins immediately before the
 * active caller exchange.
 */
export function runtimeContextBeforeActiveTurn(
  assembled: readonly Message[],
  transcript: readonly Message[],
  continuations?: WeakSet<Message>
): Message[] {
  let activeUser: Message | undefined;
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const message = transcript[index]!;
    if (message.role === "user" && !isPromptCacheHintOrigin(message) && !continuations?.has(message)) {
      activeUser = message;
      break;
    }
  }
  if (activeUser === undefined || !assembled.includes(activeUser)) return [...assembled];
  const original = new Set(transcript);
  const stable: Message[] = [];
  const hints: Message[] = [];
  for (const message of assembled) {
    if (message.role === "user" && !original.has(message) && isPromptCacheHintOrigin(message)) hints.push(message);
    else stable.push(message);
  }
  if (hints.length === 0) return [...assembled];
  const at = stable.indexOf(activeUser);
  return [...stable.slice(0, at), ...hints, ...stable.slice(at)];
}

/** Only caller-owned request options participate; inherited cache hints are not requests. */
export function requestPromptCache(request: ModelRequest): ModelRequest["promptCache"] {
  const cache = Object.hasOwn(request, "promptCache") ? ownField(request, "promptCache") : undefined;
  return cacheHints(promptCacheMode(request), cache);
}

/** Shared by Chat Completions and Responses, including their streaming body builders. */
export function promptCacheKeyField(request: ModelRequest): JsonObject {
  const cache = requestPromptCache(request);
  const key = cache !== undefined && Object.hasOwn(cache, "key") ? ownField(cache, "key") : undefined;
  return typeof key === "string" ? { prompt_cache_key: key } : {};
}

export function promptCacheBreakpoints(request: ModelRequest): NonNullable<ModelRequest["promptCache"]>["breakpoints"] {
  const cache = requestPromptCache(request);
  if (cache === undefined || !Object.hasOwn(cache, "breakpoints")) return undefined;
  const value: unknown = ownField(cache, "breakpoints");
  if (!Array.isArray(value) || [...value].some((item) => item !== "system" && item !== "tools" && item !== "lastMessage")) {
    throw new Error("promptCache.breakpoints must be an array of system, tools or lastMessage.");
  }
  return [...new Set(value)];
}

function wireObject(value: JsonValue | undefined): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Work on the serialized message list, not caller-owned messages. Media and tool calls do not
// declare cache_control in the chat schema; scan back for the last eligible text instead.
function markLastText(messages: JsonValue[], system: boolean): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!wireObject(message) || (message.role === "system") !== system) continue;
    const content = message.content, cache_control = { type: "ephemeral" };
    if (typeof content === "string" && content.length > 0) {
      messages[i] = { ...message, content: [{ type: "text", text: content, cache_control }] };
      return;
    }
    if (!Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0; j--) {
      const part = content[j];
      if (!wireObject(part) || part.type !== "text" || typeof part.text !== "string" || !part.text.length) continue;
      const parts = [...content];
      parts[j] = { ...part, cache_control };
      messages[i] = { ...message, content: parts };
      return;
    }
  }
}

/**
 * OpenRouter's {@link https://openrouter.ai/docs/guides/best-practices/prompt-caching#explicit-cache-breakpoints-fine-grained-control | explicit breakpoints}
 * use cache_control on text parts. Its {@link https://openrouter.ai/docs/api/api-reference/chat/send-chat-completion-request | chat schema}
 * also accepts it on function-tool entries, not inside the function or its parameters. Gemini uses only the last normal message breakpoint.
 */
export function withOpenRouterCacheBreakpoints(postUrl: string, request: ModelRequest, body: JsonObject, anthropicDefault = false): JsonObject {
  // With no promptCache.breakpoints, only a provider built for the default (anthropicDefault) gets it (see the end).
  const url = URL.parse(postUrl);
  if (url?.origin !== "https://openrouter.ai" || url.pathname !== "/api/v1/chat/completions") return body;

  // Use the candidates actually going on the wire. Every candidate must accept each marker.
  const models = Object.hasOwn(body, "models") ? body.models : [];
  if (!Object.hasOwn(body, "model") || !Array.isArray(models)) return body;
  let lastMessageOnly = false;
  for (const id of [body.model, ...models]) {
    if (typeof id !== "string") return body;
    if (id.startsWith("anthropic/")) continue;
    if (!id.startsWith("google/gemini")) return body;
    lastMessageOnly = true;
  }

  const points = promptCacheBreakpoints(request) ?? (lastMessageOnly ? undefined : openRouterAnthropicDefaultBreakpoints(request));
  if (!points?.length || (promptCacheBreakpoints(request) === undefined && (!anthropicDefault || presetOnWire(body)))) return body;
  const agent = Object.hasOwn(request, "agent") ? ownField(request, "agent") : undefined;
  if (agent && ownField(agent, "promptCaching") === false) return body;
  if (Array.isArray(body.messages)) {
    if (!lastMessageOnly && points.includes("system")) markSystemBreakpoint(body.messages, promptCacheBreakpoints(request) === undefined);
    if (points.includes("lastMessage")) markLastText(body.messages, false);
  }
  if (!lastMessageOnly && points.includes("tools") && Object.hasOwn(body, "tools") && Array.isArray(body.tools)) {
    // A server tool may follow the caller's last function, but only function tools accept the marker.
    for (let i = body.tools.length - 1; i >= 0; i--) {
      const tool = body.tools[i];
      if (wireObject(tool) && tool.type === "function") {
        body.tools[i] = { ...tool, cache_control: { type: "ephemeral" } };
        break;
      }
    }
  }
  return body;
}

/** Capture before dispatch; routing labels can be short and are not registered credentials. */
export function promptCacheDiagnosticMask(request: ModelRequest): (text: string) => string {
  const key = promptCacheKeyField(request).prompt_cache_key;
  const spellings = typeof key === "string" && key.length > 0 ? [JSON.stringify(key).slice(1, -1), key] : [];
  return (text) => spellings.reduce((result, spelling) => result.split(spelling).join("[redacted]"), text);
}

/** Keep the original typed status, refusal classification and captured dispatch metadata. */
export function promptCacheHttpError(providerId: string, response: Response, mask: (text: string) => string) {
  return modelProviderHttpError(providerId, response, "", mask);
}

/**
 * A message whose own `metadata` holds this key as `true` is a stable cache breakpoint: AnthropicMessagesProvider puts a
 * second `cache_control` on its last cacheable block, next to the last-message one, while prompt caching is on. Other
 * providers ignore it. A request that rewrites older messages marks the last message it left unchanged, so the provider's
 * cached prefix up to it is read and only the rewritten tail is written.
 */
export const OMEGA_STABLE_CACHE_BREAKPOINT_KEY = "omegaStableCacheBreakpoint";

/** Anchored match for Google Gemini and Vertex AI OpenAI-compatible endpoints (exact host or `<region>-aiplatform.googleapis.com`). */
const GOOGLE_OPENAI_COMPATIBLE_HOST = /^(?:generativelanguage|(?:[a-z0-9-]+-)?aiplatform)\.googleapis\.com$/;

/**
 * Endpoints whose OpenAI-compatible chat/completions translation layer rejects `prompt_cache_key`
 * (Google Gemini API and Vertex AI Gemini OpenAPI).
 */
export function isGoogleGeminiOpenAiCompatibleUrl(url: string): boolean {
  const parsed = URL.parse(url);
  return parsed !== null && regExpTest(GOOGLE_OPENAI_COMPATIBLE_HOST, parsed.hostname.toLowerCase());
}

/**
 * Omit `prompt_cache_key` on Chat Completions endpoints known or learned to reject the field
 * (Google Gemini / Vertex OpenAPI, NVIDIA), while preserving sticky `prompt_cache_key` on OpenAI,
 * OpenRouter, gateways, and compatible backends.
 */
export function chatCompletionsPromptCacheKeyField(
  postUrl: string,
  request: ModelRequest,
  promptCacheKeyUnsupported = false
): JsonObject {
  if (promptCacheKeyUnsupported || isGoogleGeminiOpenAiCompatibleUrl(postUrl) || refusesUnknownFields(postUrl)) return {};
  return promptCacheKeyField(request);
}

// Declared last so the lines above keep their numbers (docs cite them).
/**
 * NVIDIA's hosted models are served by different engines behind one address. Some refuse a field they don't know with a 422
 * that names no field ("input rejected by content safety screening"), so nothing tells which one it was.
 */
function refusesUnknownFields(postUrl: string): boolean {
  return URL.parse(postUrl)?.hostname.toLowerCase() === "integrate.api.nvidia.com";
}

/**
 * The breakpoints a request that names none gets from a provider built for the OpenRouter Anthropic default (the caller's
 * `anthropicDefault`) when every model on the wire is `anthropic/*`: the native provider's default, the last system
 * text, the last function tool and the last message (three markers, under Anthropic's limit of four). Like that default it
 * marks only a request that holds an assistant turn or offers tools (an agent loop), so a single tool-less call never pays
 * for a cache write. `promptCache.breakpoints` replace it (`[]` sends none); `agent.promptCaching: false` turns it off.
 */
function openRouterAnthropicDefaultBreakpoints(request: ModelRequest): NonNullable<ModelRequest["promptCache"]>["breakpoints"] {
  const agentLoop = request.messages.some((message) => message.role === "assistant") || (request.tools?.length ?? 0) > 0;
  return agentLoop ? ["system", "tools", "lastMessage"] : undefined;
}

/**
 * Places the `system` breakpoint. A caller's own list marks the last system text. The default marks the last text of
 * the leading system messages, the stable instructions, as the native provider marks its system prompt: a system
 * message the runtime adds later in the conversation (a turn hint, such as the budget warning) never takes the marker,
 * so the cached prefix up to the instructions holds from one request to the next.
 */
function markSystemBreakpoint(messages: JsonValue[], defaulted: boolean): void {
  if (!defaulted) return markLastText(messages, true);
  const first = messages.findIndex((message) => !wireObject(message) || message.role !== "system");
  const leading = messages.slice(0, first === -1 ? messages.length : first);
  markLastText(leading, true);
  messages.splice(0, leading.length, ...leading);
}

/**
 * True when a preset is on the wire: `body.preset`, or an `@preset/` model such as
 * `anthropic/claude-sonnet-4.5@preset/team`. A preset can choose models other than the ones on the wire, so the default
 * never marks such a body, even from a provider built for it (its `openRouter` options can change after it is built).
 */
function presetOnWire(body: JsonObject): boolean {
  const models = Object.hasOwn(body, "models") && Array.isArray(body.models) ? body.models : [];
  return (Object.hasOwn(body, "preset") && body.preset !== undefined)
    || [body.model, ...models].some((id) => typeof id === "string" && id.includes("@preset/"));
}

/**
 * For a provider whose requests may or may not be charged for cache writes, keyed by its `hardBudget`: whether this
 * request can cause one. A hard budget asks before it reserves, so a call that cannot write to the cache is not held to
 * the cache-write rate. A provider without an entry is reserved at the highest rate its price carries.
 */
export const hardBudgetCacheWriteChecks = new WeakMap<object, (request: ModelRequest) => boolean>();

/**
 * Whether an OpenRouter Chat Completions body for a `google/gemini*` model can be charged for a cache write: OpenRouter
 * charges for one only when the body carries a `cache_control` marker. Read from the body Omega builds, with its markers
 * placed: a caller's own `fetch` can still change it. True for another model on the wire, such as one set by `extraBody`.
 */
export function geminiBodyWritesCache(body: JsonObject): boolean {
  if (typeof body.model !== "string" || !body.model.startsWith("google/gemini")) return true;
  return JSON.stringify(body).includes('"cache_control":');
}

/** The roles a message can have, and what other programs call them in a saved chat. */
const MESSAGE_ROLES: ReadonlySet<unknown> = new Set(["system", "developer", "user", "assistant", "tool"]);
const OTHER_ROLE_NAMES: ReadonlyMap<unknown, Message["role"]> = new Map<unknown, Message["role"]>([
  ["human", "user"], ["ai", "assistant"], ["bot", "assistant"], ["model", "assistant"], ["function", "tool"]
]);
const BINARY_PARTS: ReadonlySet<unknown> = new Set(["image", "audio", "video", "file"]);
const leftOutPart = (kind: string): ContentPart => ({ type: "text", text: `[${kind} of this earlier message could not be read and was left out.]` });

/**
 * A caller's history as a request can hold it. A chat that was imported, saved by an older version or cut off while it was
 * written can hold content that is `null`, a part without its text, call arguments still written as a string, or data that
 * does not serialize. One of those makes the provider refuse every later turn. What can be read stays, the rest becomes a
 * short note in its place. Pure: a message that is fine is the same object, and a history without a fault is returned as is.
 */
export function sendableHistory(messages: readonly Message[]): readonly Message[] {
  if (!Array.isArray(messages)) return messages;
  const sendable = messages.map(sendableMessage);
  return sendable.every((message, index) => message === messages[index])
    ? messages
    : sendable.filter((message) => message !== undefined);
}

/** One message of {@link sendableHistory}: itself when it is fine, and undefined when there is nothing in it to send. */
export function sendableMessage(message: Message): Message | undefined {
  if (message === null || typeof message !== "object") return undefined;
  const givenRole: unknown = ownField(message, "role"), role = MESSAGE_ROLES.has(givenRole) ? message.role : OTHER_ROLE_NAMES.get(givenRole);
  const content = sendableContent(ownField(message, "content"));
  const givenCalls: unknown = ownField(message, "toolCalls"), calls = sendableCalls(givenCalls);
  // Nobody knows who wrote it: its text is told as what it is, not as the words of the person.
  if (role === undefined) return textOf(content) === "" ? undefined : rewrittenAs(message, { role: "user", content: `[Earlier message of an unknown author]\n${textOf(content)}` });
  const isFine = role === givenRole && content === message.content && calls === givenCalls;
  if (isFine) return message;
  // It had no content that could be read: an answer that was cut off before its first word.
  if (role !== "tool" && calls === undefined && content.length === 0) return undefined;
  const { toolCalls: _calls, ...rest } = message;
  return rewrittenAs(message, { ...rest, role, content, ...(calls === undefined ? {} : { toolCalls: calls }) });
}

/** Text of Omega's own stays marked as that, also before the message is bound to a request. */
function rewrittenAs(message: Message, target: Message): Message {
  const kind = isPromptCacheHintOrigin(message) ? "prompt-cache-hint" : undefined;
  return carryProviderMessageMask(message, isProtectedProviderMessageOrigin(message) ? protectProviderMessageOrigin(target, kind) : target);
}

function sendableContent(content: unknown): Message["content"] {
  if (typeof content === "string") return content;
  if (content === undefined || content === null) return "";
  if (!Array.isArray(content)) return serialized(content) ?? "[The content of this earlier message could not be read and was left out.]";
  const parts = content.map(sendablePart);
  return parts.every((part, index) => part === content[index]) ? content : parts;
}

function sendablePart(part: unknown): ContentPart {
  if (typeof part === "string") return { type: "text", text: part };
  if (!isRecord(part)) return leftOutPart("A part");
  const type = ownField(part, "type"), text = ownField(part, "text");
  if (type === "event") return typeof ownField(part, "name") === "string" && serialized(ownField(part, "payload")) !== undefined ? part as unknown as ContentPart : leftOutPart("An event");
  if (BINARY_PARTS.has(type)) return part as unknown as ContentPart;
  if (type === "search_result") {
    const blocks = ownField(part, "content");
    const isWhole = [ownField(part, "source"), ownField(part, "title")].every((field) => typeof field === "string")
      && Array.isArray(blocks) && blocks.every((block) => isRecord(block) && typeof ownField(block, "text") === "string");
    return isWhole ? part as unknown as ContentPart : leftOutPart("A search result");
  }
  if (typeof text !== "string") return leftOutPart("A part");
  return type === "text" ? part as unknown as ContentPart : { type: "text", text };
}

/** The calls that name a tool, with arguments that serialize. A call keeps its place, so that its result still has one. */
function sendableCalls(calls: unknown): ToolCall[] | undefined {
  if (!Array.isArray(calls)) return undefined;
  const kept = calls.filter((call) => isRecord(call) && typeof ownField(call, "name") === "string").map((call: ToolCall) => {
    const given: unknown = ownField(call, "arguments");
    if (isRecord(given) && serialized(given) !== undefined) return call;
    const read = typeof given === "string" ? parsed(given) : undefined;
    return { ...call, arguments: isRecord(read) ? read as JsonObject : {} };
  });
  if (kept.length === 0) return calls.length === 0 ? calls : undefined;
  return kept.length === calls.length && kept.every((call, index) => call === calls[index]) ? calls : kept;
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const textOf = (content: Message["content"]): string =>
  typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n");

/** Undefined for what JSON cannot hold: a value that contains itself, a BigInt, a function. */
function serialized(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Most values {@link jsonCharsAtLeast} looks at: more than any request holds, and still a few milliseconds. */
const MOST_VALUES_COUNTED = 200_000;

/**
 * How many characters `value` takes in a request. For what does not serialize it is an estimate on the high side, so that the
 * size of a request is never unknown: every string and name in it counts, one that is reached twice counts twice, and one
 * that contains itself ends there. Runs no code of the value.
 */
export function jsonCharsAtLeast(value: unknown): number {
  const exact = serialized(value)?.length;
  if (exact !== undefined) return exact;
  let chars = 0, left = MOST_VALUES_COUNTED;
  const within = new Set<object>();
  const count = (one: unknown): void => {
    left -= 1;
    if (one === null || typeof one !== "object") {
      chars += (typeof one === "string" || typeof one === "bigint" ? String(one).length : 24) + 3;
      return;
    }
    chars += 24;
    if (within.has(one)) return;
    within.add(one);
    for (const [name, field] of Object.entries(Object.getOwnPropertyDescriptors(one))) {
      if (left <= 0) break;
      chars += name.length + 3;
      count(field.value);
    }
    within.delete(one);
  };
  count(value);
  return left > 0 ? chars : chars * 2;
}
import { carryProviderMessageMask, isProtectedProviderMessageOrigin, protectProviderMessageOrigin } from "./provider-secret-mask.js";
import type { ContentPart, ToolCall } from "./types.js";

/** A one-shot request cannot accidentally inherit the regular conversation's cache hints. */
export function promptCacheMode(request: Pick<ModelRequest, "promptCacheMode">): ModelRequest["promptCacheMode"] {
  const mode = Object.hasOwn(request, "promptCacheMode") ? ownField(request, "promptCacheMode") : undefined;
  if (mode !== undefined && mode !== "system-only" && mode !== "off") throw new TypeError('promptCacheMode must be "system-only" or "off".');
  return mode;
}

function cacheHints(mode: ModelRequest["promptCacheMode"], cache: ModelRequest["promptCache"]): ModelRequest["promptCache"] {
  if (mode) return { breakpoints: mode === "off" ? [] : ["system"] };
  return cache !== null && typeof cache === "object" && !Array.isArray(cache) ? cache : undefined;
}

import type { ModelResponse, ModelUsage } from "./types.js";

type Ttl = "5m" | "1h";
type Change = "compaction" | "media_eviction";
type KeepAlive = (hint: { ttl: Ttl; refreshAfterMs: number; prefixTokens: number }) => void;
const lifetime = { "5m": 300_000, "1h": 3_600_000 };
const ttlHint = Symbol("session cache lifetime");
const sessions = new WeakMap<object, Map<string, Ttl>>();
const zeroReads = new WeakSet<ModelUsage>();

// Normalized usage omits zeros. Preserve an explicit miss without inventing one on a provider that reported nothing.
export function trackCacheRead(read: number | undefined): {
  -readonly [K in keyof ModelUsage]: ModelUsage[K];
} {
  const usage = {};
  if (read === 0) zeroReads.add(usage);
  return usage;
}

export function sessionCacheTtl(request: ModelRequest): Ttl | undefined {
  const hint = (request as ModelRequest & { [ttlHint]?: Ttl })[ttlHint];
  const cache = requestPromptCache(request);
  return (
    hint ?? (cache && Object.hasOwn(cache, "key") && ownField(cache, "key") ? "5m" : undefined)
  );
}

// Bound retained state to a digest and a lifetime per active session, never a prompt or a routing key.
function pinnedTtl(runtime: object, key: string, requested: Ttl): Ttl {
  const active = sessions.get(runtime) ?? new Map<string, Ttl>();
  sessions.set(runtime, active);
  const ttl = active.get(key) ?? requested;
  active.delete(key);
  active.set(key, ttl);
  if (active.size > 1024) active.delete(active.keys().next().value!);
  return ttl;
}

function count(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

type Sample = {
  request: ModelRequest;
  route: string;
  tokens: number;
  at: number;
  ttl: Ttl | undefined;
};

// Compare only on a measured drop. Appending a turn is normal. Do not inspect arbitrary metadata or trace content.
function prefixChanged(previous: ModelRequest, next: ModelRequest): boolean {
  if (previous.messages.length > next.messages.length) return true;
  return previous.messages.some((message, i) => {
    const current = next.messages[i];
    return (
      !current ||
      current.role !== message.role ||
      (typeof message.content === "string" && current.content !== message.content)
    );
  });
}

type SessionScope = readonly [
  tenant: { readonly userId?: string; readonly orgId?: string; readonly workspaceId?: string },
  agentId: string,
  modelId: string,
  sessionId: string | undefined,
];

// FNV-1a 128 for the in-memory TTL map only. Never serialize a config object or retain a routing key.
function sessionFingerprint([tenant, agentId, modelId, sessionId]: SessionScope): string | undefined {
  const ids = [
    ownField(tenant, "userId"),
    ownField(tenant, "orgId"),
    ownField(tenant, "workspaceId"),
    agentId,
    modelId,
    sessionId,
  ];
  let serialized = "";
  for (const id of ids) {
    if (id !== undefined && typeof id !== "string") return undefined;
    serialized += id === undefined ? "-1:" : `${id.length}:${id}`;
  }
  let hash = 0x6c62272e07bb014262b821756295c58dn;
  for (const byte of Buffer.from(serialized, "utf16le")) {
    hash = BigInt.asUintN(128, (hash ^ BigInt(byte)) * 0x1000000000000000000013bn);
  }
  return hash.toString(16).padStart(32, "0");
}

/** One observer per run. A transport retry is still one logical request. */
export function promptCacheHealth(
  runtime: object,
  scope: SessionScope | undefined,
  options: {
    promptCacheMode?: ModelRequest["promptCacheMode"];
    promptCacheTtl?: Ttl | undefined;
    onPromptCacheKeepAlive?: KeepAlive | undefined;
  },
) {
  const mode = ownField(options, "promptCacheMode");
  const requested = ownField(options, "promptCacheTtl");
  const notify = ownField(options, "onPromptCacheKeepAlive");
  const key = scope && sessionFingerprint(scope);
  let previous: Sample | undefined;
  let change: Change | undefined;
  let sent: ModelRequest | undefined;
  let at = 0;
  let evictions = 0;
  let ttl: Ttl | undefined;
  return {
    hints(routingKey: string | undefined, enabled: boolean) {
      if (mode !== undefined) return { promptCacheMode: mode };
      if (!enabled) return {};
      ttl ??=
        key === undefined ? requested : (sessions.get(runtime)?.get(key) ?? requested ?? "5m");
      return {
        ...(routingKey === undefined ? {} : { promptCache: { key: routingKey } }),
        ...(ttl === undefined ? {} : { [ttlHint]: ttl }),
      };
    },
    changed(reason: Change) {
      change = reason;
    },
    request(request: ModelRequest, refit?: "tool_result_media" | "context_overflow", evicted = 0) {
      if (evicted > evictions) change = "media_eviction";
      evictions = evicted;
      if (refit) change = refit === "tool_result_media" ? "media_eviction" : "compaction";
      sent = request;
      at = performance.now();
      return request;
    },
    response(
      telemetry: JsonObject,
      response: ModelResponse,
      defaults?: JsonObject,
      providerTtl?: Ttl,
    ): JsonObject {
      if (!sent || promptCacheMode(sent) || ownField(sent.agent ?? {}, "promptCaching") === false)
        return telemetry;
      const usage = response.usage;
      const actual =
        count(usage?.cacheReadInputTokens) ?? (usage && zeroReads.has(usage) ? 0 : undefined);
      const written = count(usage?.cacheWriteInputTokens);
      const prior = previous;
      const cause = change;
      previous = undefined;
      change = undefined;
      // Only bind the session after a cacheable turn. A failed call or an uncached first turn cannot choose its TTL.
      if (key && ttl && (defaults?.cacheTtl || actual || written))
        ttl = pinnedTtl(runtime, key, ttl);
      if (actual === undefined && written === undefined) return telemetry;
      const route = JSON.stringify([
        telemetry.selectedProviderId ?? telemetry.providerName,
        telemetry.responseModel,
        response.metadata?.fallbackTo,
      ].map((id) => typeof id === "string" ? id : undefined));
      const expected = prior?.route === route ? prior.tokens : undefined;
      const tokens = (actual ?? 0) + (written ?? 0);
      const effective =
        defaults?.cacheTtl === "1h" || defaults?.cacheTtl === "5m"
          ? defaults.cacheTtl
          : (providerTtl ?? ttl);
      if (tokens > 0 && Number.isSafeInteger(tokens)) {
        previous = { request: sent, route, tokens, at, ttl: effective };
        if (notify && effective) {
          const refreshAfterMs = Math.max(
            0,
            lifetime[effective] - 30_000 - Math.ceil(performance.now() - at),
          );
          if (refreshAfterMs > 0) {
            try {
              void Promise.resolve(
                notify({ ttl: effective, refreshAfterMs, prefixTokens: tokens }),
              ).catch(() => {});
            } catch {
              /* A scheduling hint must never fail the turn. */
            }
          }
        }
      }
      const dropped = prior && expected !== undefined && actual !== undefined && actual < expected;
      const reason = dropped
        ? (cause ??
          (prior.ttl && at - prior.at >= lifetime[prior.ttl]
            ? "expiry"
            : prefixChanged(prior.request, sent)
              ? "prompt_mutation"
              : "unknown"))
        : undefined;
      return {
        ...telemetry,
        cacheHealth: {
          ...(expected !== undefined ? { expectedPrefixTokens: expected } : {}),
          ...(actual !== undefined ? { cacheReadInputTokens: actual } : {}),
          ...(reason ? { dropReason: reason } : {}),
        },
      };
    },
  };
}
