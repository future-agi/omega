import type { JsonValue, ModelRequest, ModelToolSchema } from "@omega/core";
import type {
  OmegaGatewayRoutingOptions,
  OmegaGatewaySurface,
} from "@omega/model-provider-adapter";

const OMEGA_SURFACE_HEADER = "X-Omega-Surface" as const;
const OMEGA_SESSION_ID_HEADER = "X-Omega-Session-Id" as const;
const OMEGA_EVAL_FLEX_HEADER = "X-Omega-Eval-Flex" as const;
const OMEGA_GATEWAY_SURFACES = ["omega_tui", "omega_eval"] as const;
const OMEGA_DYNAMIC_SESSION_PLACEHOLDER = "{session_id}" as const;

export interface PinModelRequestPrefixOptions {
  readonly sessionId?: string;
  readonly sortTools?: boolean;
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

function canonicalizeJsonForPromptCache<T extends JsonValue>(value: T): T {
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
    if (key === "__proto__") continue;
    if (!Object.hasOwn(source, key)) continue;
    const entry = source[key];
    if (entry !== undefined) {
      entries.push([key, canonicalizeJsonForPromptCache(entry)]);
    }
  }
  return Object.fromEntries(entries) as unknown as T;
}

function canonicalizeToolDefinitionForCache<T extends ModelToolSchema>(tool: T): T {
  return {
    ...tool,
    inputSchema: canonicalizeJsonForPromptCache(tool.inputSchema),
  };
}

/**
 * Lightweight zero-runtime-dep mirror of `@omega/model-provider-adapter`'s gateway routing
 * helpers so `omega chat` startup never pulls in the adapter package graph.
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

/** Pin deterministic tool-schema ordering and optional sticky `promptCache.key` without importing `@omega/model-provider-adapter`. */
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
