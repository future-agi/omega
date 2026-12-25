/**
 * Silent Cross-Provider Failover & Effort-Drop Guard.
 *
 * Wraps an ordered pool of `ModelProvider`s into a single resilient `ModelProvider` that
 * transparently fails over on HTTP 429 rate-limit/cooldown, 403/503 transient outages,
 * provider refusals (`isProviderRefusalError`), or silent `reasoning_tokens === 0` effort
 * drops on high-effort turns — while respecting the one-key replay safety gate.
 */

import { isProviderRefusalError } from "./dual-family-tribunal.js";
import { isOneKeyFailoverForbidden } from "./one-key-gateway.js";
import type {
  Modality,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
} from "./types.js";

/** Machine-readable reason why the resilient router failed over to a backup provider. */
export type ProviderFailoverReason =
  "rate_limit_429" | "transient_403_503" | "provider_refusal" | "effort_drop" | "provider_error";

/** Telemetry record emitted whenever the router transparently switches providers. */
export interface ProviderFailoverEvent {
  readonly fromProviderId: string;
  readonly toProviderId: string;
  readonly reason: ProviderFailoverReason;
  readonly statusCode?: number;
  readonly detail?: string;
  readonly cooldownUntilMs?: number;
  readonly timestampMs: number;
}

/** Configuration for `createResilientProviderRouter`. */
export interface ResilientProviderRouterOptions {
  /** Logical provider id exposed by the router (defaults to `resilient:<first.id>`). */
  readonly id?: string;
  /** Cooldown duration (ms) after a 429 or 403/503 outage on a provider. Default: 60,000 ms. */
  readonly cooldownMs?: number;
  /** Maximum failover hops per request (defaults to `providers.length - 1`). */
  readonly maxFailovers?: number;
  /** Detect silent `reasoning_tokens === 0` effort drops on high-effort requests. Default: true. */
  readonly detectEffortDrop?: boolean;
  /** Deterministic clock hook (defaults to `Date.now`). */
  readonly now?: () => number;
  /** Optional callback notified whenever transparent failover occurs. */
  readonly onFailover?: (event: ProviderFailoverEvent) => void;
}

/** Resilient `ModelProvider` with cooldown inspection and reset controls. */
export interface ResilientModelProvider extends ModelProvider {
  /** Snapshot of active provider cooldown expirations (`providerId -> expiresAtMs`). */
  getCooldowns(): ReadonlyMap<string, number>;
  /** Clear a provider active cooldown immediately. */
  resetCooldown(providerId: string): void;
}

const HIGH_EFFORT_LEVELS: ReadonlySet<string> = new Set(["high", "xhigh", "max"]);

function extractStatusCode(error: unknown): number | undefined {
  if (error !== null && typeof error === "object") {
    const rec = error as Record<string, unknown>;
    for (const key of ["status", "statusCode", "httpStatus"]) {
      if (Object.hasOwn(rec, key)) {
        const val = rec[key];
        if (typeof val === "number" && Number.isInteger(val) && val >= 100 && val <= 599) {
          return val;
        }
      }
    }
  }
  const msg = error instanceof Error ? error.message : String(error ?? "");
  for (const code of [429, 503, 502, 504, 403]) {
    if (msg.includes(String(code))) return code;
  }
  return undefined;
}

/**
 * Classify whether a provider error warrants transparent failover to another healthy provider.
 */
export function classifyProviderFailoverError(error: unknown): {
  readonly retryable: boolean;
  readonly reason: ProviderFailoverReason;
  readonly statusCode?: number;
} {
  if (isProviderRefusalError(error)) {
    return { retryable: true, reason: "provider_refusal" };
  }
  const statusCode = extractStatusCode(error);
  const msg = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  if (
    statusCode === 429 ||
    msg.includes("rate limit") ||
    msg.includes("model_cooldown") ||
    msg.includes("too many requests") ||
    msg.includes("quota exceeded")
  ) {
    return {
      retryable: true,
      reason: "rate_limit_429",
      ...(statusCode !== undefined ? { statusCode } : {}),
    };
  }
  if (
    statusCode === 403 ||
    statusCode === 503 ||
    statusCode === 502 ||
    statusCode === 504 ||
    msg.includes("service unavailable") ||
    msg.includes("overloaded") ||
    msg.includes("oauth authentication is currently not allowed")
  ) {
    return {
      retryable: true,
      reason: "transient_403_503",
      ...(statusCode !== undefined ? { statusCode } : {}),
    };
  }
  return {
    retryable: false,
    reason: "provider_error",
    ...(statusCode !== undefined ? { statusCode } : {}),
  };
}

function isHighEffortRequest(request: ModelRequest): boolean {
  const rec = request as unknown as Record<string, unknown>;
  if (Object.hasOwn(rec, "reasoningEffort") && typeof rec.reasoningEffort === "string") {
    return HIGH_EFFORT_LEVELS.has(rec.reasoningEffort.toLowerCase());
  }
  if (Object.hasOwn(rec, "effort") && typeof rec.effort === "string") {
    return HIGH_EFFORT_LEVELS.has(rec.effort.toLowerCase());
  }
  if (
    Object.hasOwn(rec, "reasoning") &&
    rec.reasoning !== null &&
    typeof rec.reasoning === "object"
  ) {
    const reasoning = rec.reasoning as Record<string, unknown>;
    if (Object.hasOwn(reasoning, "effort") && typeof reasoning.effort === "string") {
      return HIGH_EFFORT_LEVELS.has(reasoning.effort.toLowerCase());
    }
  }
  return false;
}

/**
 * Detect a silent reasoning effort drop: a high-effort request whose response reports
 * `reasoningTokens === 0` (or `reasoning_tokens === 0`) with no reasoning blocks.
 */
export function detectSilentEffortDrop(response: ModelResponse, request?: ModelRequest): boolean {
  if (request !== undefined && !isHighEffortRequest(request)) return false;
  if (response.reasoning !== undefined && response.reasoning.length > 0) return false;
  const usage = response.usage as unknown as Record<string, unknown> | undefined;
  if (usage === undefined || usage === null || typeof usage !== "object") return false;
  for (const key of ["reasoningTokens", "reasoning_tokens"]) {
    if (Object.hasOwn(usage, key)) {
      const val = usage[key];
      if (typeof val === "number" && val === 0) return true;
    }
  }
  return false;
}

/**
 * Create a self-healing `ModelProvider` router over an ordered list of providers.
 * Transparently fails over on 429 cooldowns, 403/503 outages, refusals, and high-effort drops.
 */
export function createResilientProviderRouter(
  providers: readonly ModelProvider[],
  options: ResilientProviderRouterOptions = {},
): ResilientModelProvider {
  if (providers.length === 0) {
    throw new RangeError("createResilientProviderRouter requires at least one ModelProvider.");
  }

  const now = options.now ?? (() => Date.now());
  const cooldownMs = Math.max(1, Math.floor(options.cooldownMs ?? 60_000));
  const maxFailovers = Math.max(
    0,
    Math.min(providers.length - 1, Math.floor(options.maxFailovers ?? providers.length - 1)),
  );
  const detectEffortDrop = options.detectEffortDrop ?? true;
  const cooldowns = new Map<string, number>();

  const supportsSet = new Set<Modality>();
  for (const p of providers) {
    for (const m of p.supports) supportsSet.add(m);
  }
  const primary = providers[0]!;

  function selectCandidates(): readonly ModelProvider[] {
    const t = now();
    const healthy: ModelProvider[] = [];
    const cooling: Array<{ readonly provider: ModelProvider; readonly until: number }> = [];
    for (const provider of providers) {
      const until = cooldowns.get(provider.id);
      if (until === undefined || until <= t) {
        cooldowns.delete(provider.id);
        healthy.push(provider);
      } else {
        cooling.push({ provider, until });
      }
    }
    if (healthy.length > 0) return healthy;
    cooling.sort((a, b) => a.until - b.until);
    return cooling.map((entry) => entry.provider);
  }

  function recordCooldown(providerId: string, reason: ProviderFailoverReason): number | undefined {
    if (reason === "rate_limit_429" || reason === "transient_403_503") {
      const until = now() + cooldownMs;
      cooldowns.set(providerId, until);
      return until;
    }
    return undefined;
  }

  const router: ResilientModelProvider = {
    id: options.id ?? `resilient:${primary.id}`,
    supports: [...supportsSet],
    ...(primary.capabilities !== undefined ? { capabilities: primary.capabilities } : {}),
    ...(primary.limits !== undefined ? { limits: primary.limits } : {}),
    ...(primary.billing !== undefined ? { billing: primary.billing } : {}),
    ...(primary.billingSource !== undefined ? { billingSource: primary.billingSource } : {}),

    async generate(request: ModelRequest): Promise<ModelResponse> {
      const candidates = selectCandidates();
      const attemptLimit = Math.min(candidates.length, maxFailovers + 1);
      let lastError: unknown;
      let lastEffortDropResponse: ModelResponse | undefined;

      for (let i = 0; i < attemptLimit; i += 1) {
        const current = candidates[i]!;
        const next = i + 1 < attemptLimit ? candidates[i + 1] : undefined;
        try {
          const response = await current.generate(request);
          if (detectEffortDrop && detectSilentEffortDrop(response, request) && next !== undefined) {
            lastEffortDropResponse = response;
            options.onFailover?.({
              fromProviderId: current.id,
              toProviderId: next.id,
              reason: "effort_drop",
              detail: "high-effort request returned reasoningTokens === 0",
              timestampMs: now(),
            });
            continue;
          }
          return response;
        } catch (error) {
          lastError = error;
          if (next === undefined) throw error;
          if (
            isOneKeyFailoverForbidden(error, {
              from: current.billingSource,
              to: next.billingSource,
            })
          ) {
            throw error;
          }
          const classified = classifyProviderFailoverError(error);
          if (!classified.retryable) throw error;
          const cooldownUntilMs = recordCooldown(current.id, classified.reason);
          options.onFailover?.({
            fromProviderId: current.id,
            toProviderId: next.id,
            reason: classified.reason,
            ...(classified.statusCode !== undefined ? { statusCode: classified.statusCode } : {}),
            detail: error instanceof Error ? error.message : String(error),
            ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
            timestampMs: now(),
          });
        }
      }

      if (lastEffortDropResponse !== undefined) return lastEffortDropResponse;
      throw lastError ?? new Error("All providers failed in ResilientModelProvider.");
    },

    async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const candidates = selectCandidates();
      const attemptLimit = Math.min(candidates.length, maxFailovers + 1);
      let lastError: unknown;

      for (let i = 0; i < attemptLimit; i += 1) {
        const current = candidates[i]!;
        const next = i + 1 < attemptLimit ? candidates[i + 1] : undefined;
        let yieldedAny = false;
        try {
          if (typeof current.stream === "function") {
            for await (const event of current.stream(request)) {
              yieldedAny = true;
              yield event;
            }
            return;
          }
          const response = await current.generate(request);
          const text = typeof response.content === "string" ? response.content : "";
          if (text.length > 0) {
            yieldedAny = true;
            yield { kind: "model.stream.delta", content: text } as ModelStreamEvent;
          }
          yield { kind: "model.stream.completed", response } as ModelStreamEvent;
          return;
        } catch (error) {
          lastError = error;
          if (yieldedAny || next === undefined) throw error;
          if (
            isOneKeyFailoverForbidden(error, {
              from: current.billingSource,
              to: next.billingSource,
            })
          ) {
            throw error;
          }
          const classified = classifyProviderFailoverError(error);
          if (!classified.retryable) throw error;
          const cooldownUntilMs = recordCooldown(current.id, classified.reason);
          options.onFailover?.({
            fromProviderId: current.id,
            toProviderId: next.id,
            reason: classified.reason,
            ...(classified.statusCode !== undefined ? { statusCode: classified.statusCode } : {}),
            detail: error instanceof Error ? error.message : String(error),
            ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
            timestampMs: now(),
          });
        }
      }

      throw lastError ?? new Error("All providers failed during streaming.");
    },

    getCooldowns(): ReadonlyMap<string, number> {
      const t = now();
      const active = new Map<string, number>();
      for (const [id, until] of cooldowns.entries()) {
        if (until > t) active.set(id, until);
        else cooldowns.delete(id);
      }
      return active;
    },

    resetCooldown(providerId: string): void {
      cooldowns.delete(providerId);
    },
  };

  return router;
}
