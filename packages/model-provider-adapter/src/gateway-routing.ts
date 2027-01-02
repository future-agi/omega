import { createHash } from "node:crypto";
import type { JsonObject, JsonValue, Message, ModelRequest, ModelToolSchema } from "@omega/core";

/** Public gateway header identifying the Omega caller surface (`omega_tui` or `omega_eval`). */
export const OMEGA_SURFACE_HEADER = "X-Omega-Surface" as const;

/** Public gateway header carrying a sticky session id for upstream KV prompt-cache affinity. */
export const OMEGA_SESSION_ID_HEADER = "X-Omega-Session-Id" as const;

/** Public gateway header opting an eval workload into flex/batch routing (`"1"`). */
export const OMEGA_EVAL_FLEX_HEADER = "X-Omega-Eval-Flex" as const;

/** Permitted public Omega gateway routing surfaces. */
export const OMEGA_GATEWAY_SURFACES = ["omega_tui", "omega_eval"] as const;
/** Union of permitted public Omega gateway routing surface identifiers. */
export type OmegaGatewaySurface = (typeof OMEGA_GATEWAY_SURFACES)[number];

/** Dynamic placeholder resolved at dispatch time by provider `defaultHeaders` from `request.promptCache.key`. */
export const OMEGA_DYNAMIC_SESSION_PLACEHOLDER = "{session_id}" as const;

/** Public routing configuration for Omega TUI and Eval gateway requests. */
export interface OmegaGatewayRoutingOptions {
  /** Surface claim (`omega_tui` for interactive TUI/CLI chat, `omega_eval` for evaluation harnesses). */
  readonly surface?: OmegaGatewaySurface;
  /**
   * Sticky prompt-cache session affinity identifier sent as `X-Omega-Session-Id`.
   * When omitted while `surface` is set, defaults to `"{session_id}"` so each call resolves
   * `request.promptCache.key` dynamically at request time.
   */
  readonly sessionId?: string;
  /**
   * Attach `X-Omega-Eval-Flex: 1` for flex/batch eval routing.
   * Refused when `surface` is `"omega_tui"`.
   */
  readonly evalFlex?: boolean;
}

/** Options for {@link pinModelRequestPrefixForCache}. */
export interface PinModelRequestPrefixOptions {
  /** Sticky session id injected into `request.promptCache.key` when absent on the request. */
  readonly sessionId?: string;
  /** Sort `request.tools` deterministically by tool name (default `true`). */
  readonly sortTools?: boolean;
}

/**
 * Build public gateway routing headers (`X-Omega-Surface`, `X-Omega-Session-Id`, and optional `X-Omega-Eval-Flex: 1`).
 * Rejects unknown surfaces, control-character header injection, and `evalFlex` on `omega_tui`.
 */
export function buildOmegaGatewayRoutingHeaders(
  options?: OmegaGatewayRoutingOptions,
): Record<string, string> {
  if (options === undefined) return {};
  const headers: Record<string, string> = {};
  const surface = Object.hasOwn(options, "surface") ? options.surface : undefined;
  const sessionIdInput = Object.hasOwn(options, "sessionId") ? options.sessionId : undefined;

  if (surface !== undefined) {
    if (!(OMEGA_GATEWAY_SURFACES as readonly string[]).includes(surface)) {
      throw new TypeError(`Unsupported Omega gateway surface: ${String(surface)}`);
    }
    headers[OMEGA_SURFACE_HEADER] = surface;
  }

  const rawSessionId = sessionIdInput?.trim();
  if (rawSessionId !== undefined && rawSessionId.length > 0) {
    if (/[\r\n\0]/.test(rawSessionId)) {
      throw new TypeError("X-Omega-Session-Id must not contain CR, LF, or NUL characters.");
    }
    headers[OMEGA_SESSION_ID_HEADER] = rawSessionId;
  } else if (surface !== undefined) {
    headers[OMEGA_SESSION_ID_HEADER] = OMEGA_DYNAMIC_SESSION_PLACEHOLDER;
  }

  if (options.evalFlex === true) {
    if (surface === "omega_tui") {
      throw new TypeError(
        "X-Omega-Eval-Flex is only valid for eval requests and cannot be set on omega_tui.",
      );
    }
    headers[OMEGA_EVAL_FLEX_HEADER] = "1";
  }

  return headers;
}

/** Parse optional gateway routing options from environment variables, with explicit overrides taking precedence. */
export function resolveOmegaGatewayRoutingFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  overrides?: OmegaGatewayRoutingOptions,
): OmegaGatewayRoutingOptions | undefined {
  const envSurfaceRaw =
    readEnvField(env, "OMEGA_GATEWAY_SURFACE") ?? readEnvField(env, "OMEGA_SURFACE");
  const envSurface =
    envSurfaceRaw !== undefined &&
    (OMEGA_GATEWAY_SURFACES as readonly string[]).includes(envSurfaceRaw.toLowerCase())
      ? (envSurfaceRaw.toLowerCase() as OmegaGatewaySurface)
      : undefined;
  const envSessionId = readEnvField(env, "OMEGA_SESSION_ID");
  const envEvalFlex = parseTruthyEnv(readEnvField(env, "OMEGA_EVAL_FLEX"));

  const overrideSurface =
    overrides !== undefined && Object.hasOwn(overrides, "surface") ? overrides.surface : undefined;
  const overrideSessionId =
    overrides !== undefined && Object.hasOwn(overrides, "sessionId")
      ? overrides.sessionId
      : undefined;
  const surface = overrideSurface ?? envSurface;
  const sessionId = overrideSessionId ?? envSessionId;
  const evalFlex = overrides?.evalFlex ?? (envEvalFlex ? true : undefined);

  if (surface === undefined && sessionId === undefined && evalFlex === undefined) {
    return undefined;
  }
  return {
    ...(surface !== undefined ? { surface } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(evalFlex !== undefined ? { evalFlex } : {}),
  };
}

/**
 * Recursively canonicalize JSON object keys in deterministic UTF-16 code-unit order so tool schemas
 * serialize byte-for-byte identically across turns and restarts, maximizing KV prompt-cache reuse.
 */
export function canonicalizeJsonForPromptCache<T extends JsonValue>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonForPromptCache(item)) as unknown as T;
  }
  const source = value as Record<string, JsonValue>;
  const sortedKeys = Object.keys(source).sort(compareCodeUnits);
  const entries: Array<[string, JsonValue]> = [];
  for (const key of sortedKeys) {
    // Object.fromEntries uses CreateDataPropertyOrThrow (prototype-safe), so preserve
    // legitimate schema property names like `constructor` and `prototype`.
    if (key === "__proto__") continue;
    const entry = source[key];
    if (entry !== undefined) {
      entries.push([key, canonicalizeJsonForPromptCache(entry)]);
    }
  }
  return Object.fromEntries(entries) as unknown as T;
}

/** Canonicalize a single tool schema's `inputSchema` for byte-stable prefix serialization. */
export function canonicalizeToolDefinitionForCache<T extends ModelToolSchema>(tool: T): T {
  return {
    ...tool,
    inputSchema: canonicalizeJsonForPromptCache(tool.inputSchema),
  };
}

/**
 * Pin static system-prompt and tool-schema prefix ordering on a {@link ModelRequest} so upstream
 * KV prompt caches remain stable (>=85% hit rate across multi-turn TUI sessions and eval suites):
 *
 * 1. Leading `system` messages stay pinned in their exact order at the front of `messages` while
 *    subsequent turns remain strictly append-only.
 * 2. `tools` are deterministically sorted by UTF-16 code-unit name order and every `inputSchema`
 *    has its JSON object keys canonicalized so async tool registration order never busts the cache.
 * 3. When a concrete `sessionId` is supplied and `request.promptCache.key` is absent, sets
 *    `promptCache.key` so request body `prompt_cache_key` and `X-Omega-Session-Id` stay aligned.
 */
export function pinModelRequestPrefixForCache(
  request: ModelRequest,
  options: PinModelRequestPrefixOptions = {},
): ModelRequest {
  const sortTools = options.sortTools ?? true;
  const tools =
    request.tools !== undefined
      ? (() => {
          const canonical = request.tools.map((tool) => canonicalizeToolDefinitionForCache(tool));
          return sortTools
            ? canonical.sort((left, right) => compareCodeUnits(left.name, right.name))
            : canonical;
        })()
      : undefined;

  const rawSessionId = Object.hasOwn(options, "sessionId") ? options.sessionId : undefined;
  const sessionId = rawSessionId?.trim();
  const concreteSessionId =
    sessionId !== undefined &&
    sessionId.length > 0 &&
    sessionId !== OMEGA_DYNAMIC_SESSION_PLACEHOLDER
      ? sessionId
      : undefined;

  const existingCache = request.promptCache;
  const promptCache =
    concreteSessionId !== undefined &&
    (existingCache?.key === undefined || existingCache.key.trim().length === 0)
      ? { ...(existingCache ?? {}), key: concreteSessionId }
      : existingCache;

  return {
    ...request,
    ...(tools !== undefined ? { tools } : {}),
    ...(promptCache !== undefined ? { promptCache } : {}),
  };
}

/**
 * Compute a deterministic SHA-256 fingerprint over the static cacheable prefix of a request:
 * leading `system` messages plus canonicalized tool schemas.
 */
export function computePromptPrefixFingerprint(request: ModelRequest): string {
  const pinned = pinModelRequestPrefixForCache(request);
  const leadingSystem = leadingSystemMessages(pinned.messages).map((message) => ({
    role: message.role,
    content: canonicalizeMessageContent(message.content),
  }));
  const canonicalTools = (pinned.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
  const payload = serializeCanonicalJson({ system: leadingSystem, tools: canonicalTools });
  return createHash("sha256").update(payload).digest("hex");
}

/**
 * Measure the byte-exact shared prefix ratio (`[0, 1]`) between two consecutive canonicalized requests.
 * Useful for asserting that multi-turn TUI/eval prompts preserve >=85% cached prefix overlap.
 */
export function measurePrefixCacheOverlapRatio(previous: ModelRequest, next: ModelRequest): number {
  const prevBytes = Buffer.from(serializeCacheablePromptPrefix(previous), "utf8");
  const nextBytes = Buffer.from(serializeCacheablePromptPrefix(next), "utf8");
  if (nextBytes.length === 0) return 1;
  const limit = Math.min(prevBytes.length, nextBytes.length);
  let shared = 0;
  while (shared < limit && prevBytes[shared] === nextBytes[shared]) {
    shared += 1;
  }
  return shared / nextBytes.length;
}

function serializeCacheablePromptPrefix(request: ModelRequest): string {
  const pinned = pinModelRequestPrefixForCache(request);
  const tools = (pinned.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
  const messages = pinned.messages.map((message) => ({
    role: message.role,
    content: canonicalizeMessageContent(message.content),
    ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
  }));
  // Keep static tool schemas before growing conversation messages to reflect upstream KV-cache layout.
  return `{"tools":${serializeCanonicalJson(tools)},"messages":${serializeCanonicalJson(messages)}}`;
}

/** Deterministic JSON serialization immune to `Object.prototype.toJSON` tampering. */
function serializeCanonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : serializeCanonicalJson(item))).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort(compareCodeUnits);
    const parts: string[] = [];
    for (const key of keys) {
      if (key === "__proto__") continue;
      if (!Object.hasOwn(record, key)) continue;
      const entry = record[key];
      if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") continue;
      parts.push(`${JSON.stringify(key)}:${serializeCanonicalJson(entry)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return "null";
}

function leadingSystemMessages(messages: readonly Message[]): readonly Message[] {
  const leading: Message[] = [];
  for (const message of messages) {
    if (message.role !== "system") break;
    leading.push(message);
  }
  return leading;
}

function canonicalizeMessageContent(content: Message["content"]): JsonValue {
  if (typeof content === "string") return content;
  return canonicalizeJsonForPromptCache(content as unknown as JsonValue);
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function readEnvField(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  if (!Object.hasOwn(env, key)) return undefined;
  const value = env[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseTruthyEnv(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

/** Merge gateway routing headers below caller-supplied explicit `defaultHeaders` (case-insensitively). */
export function mergeGatewayRoutingHeaders(
  routing: OmegaGatewayRoutingOptions | undefined,
  defaultHeaders: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  const routingHeaders = buildOmegaGatewayRoutingHeaders(routing);
  const hasRouting = Object.keys(routingHeaders).length > 0;
  const hasDefaults = defaultHeaders !== undefined && Object.keys(defaultHeaders).length > 0;
  if (!hasRouting && !hasDefaults) return undefined;
  const merged = new Map<string, [string, string]>();
  for (const [name, value] of Object.entries(routingHeaders)) {
    merged.set(name.toLowerCase(), [name, value]);
  }
  for (const [name, value] of Object.entries(defaultHeaders ?? {})) {
    merged.set(name.toLowerCase(), [name, value]);
  }
  return Object.fromEntries(merged.values());
}

export type OmegaCanonicalizedJsonObject = JsonObject;
