/**
 * Chronological Action Episode Ledger (`omega-living-action-ledger/v1`).
 *
 * Captures full chronological agent execution trajectories (goal, ordered tool steps,
 * touched files, durations, errors encountered, verified resolutions, and empirical outcomes)
 * through the governed `@omega/memory` store with:
 *   - Mandatory secret/credential redaction (`scanSecretsAndPii` + `redactFindings`)
 *   - Strict fail-closed 5-ID tenancy (`orgId`, `workspaceId`, `agentId`, `ownerId`, `sessionId`)
 *   - Structural SHA-256 deduplication so repeated writes never bloat the ledger
 *   - Erasure of an episode together with its text in the change history
 */

import { createHash } from "node:crypto";
import { redactFindings, scanSecretsAndPii } from "../guards/secret-scan.js";
import { eraseOwnedMemories } from "../memory-owned-erasure.js";
import { createTenantScopedMemoryStore } from "../memory-tenant-scoped-store.js";
import type { MemoryScopeIdentity, MemoryStore } from "../stores/memory.js";
import type { JsonObject, JsonValue, MemoryRecord, MemoryScope } from "../types.js";

/** Protocol identifier stamped on Action Episode Ledger records and reports. */
export const OMEGA_LIVING_ACTION_LEDGER_PROTOCOL = "omega-living-action-ledger/v1" as const;

/** Tag stamped on every Action Episode record stored in `@omega/memory`. */
export const ACTION_EPISODE_TAG = "omega:action-episode" as const;

/** Strict 5-ID tenancy binding for living memory operations. */
export interface LivingTenantBinding {
  readonly orgId?: string;
  readonly workspaceId?: string;
  readonly agentId?: string;
  readonly ownerId?: string;
  readonly sessionId?: string;
  readonly scope?: MemoryScope;
  /** When true (default), require at least one concrete tenant identifier (fail-closed). */
  readonly strict?: boolean;
}

/** Single tool invocation step within a chronological action trajectory. */
export interface ActionToolStep {
  readonly stepIndex?: number;
  readonly tool: string;
  readonly argsSummary?: string;
  readonly touchedFiles?: readonly string[];
  readonly durationMs?: number;
  readonly status: "ok" | "error" | "skipped";
  readonly errorMessage?: string;
  readonly outputSummary?: string;
  readonly timestamp?: string;
}

/** Structured error encountered during an action trajectory and optional recovery link. */
export interface ActionErrorEvent {
  readonly code?: string;
  readonly message: string;
  readonly tool?: string;
  readonly stepIndex?: number;
  readonly recoveredByStepIndex?: number;
  readonly timestamp?: string;
}

/** Terminal outcome classification of an action episode. */
export type ActionEpisodeOutcome = "success" | "partial" | "failure" | "aborted";

/** Caller-supplied input when recording a chronological ActionEpisode. */
export interface ActionEpisodeInput {
  readonly episodeId?: string;
  readonly goal: string;
  readonly actions: readonly ActionToolStep[];
  readonly errors?: readonly ActionErrorEvent[];
  readonly resolution?: string;
  readonly outcome: ActionEpisodeOutcome;
  readonly outcomeScore?: number;
  readonly sessionId?: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly tags?: readonly string[];
  readonly recalledPlaybookIds?: readonly string[];
  readonly environmentContext?: string;
  readonly metadata?: JsonObject;
}

/** Normalized, redacted, fingerprinted Action Episode stored in `@omega/memory`. */
export interface ActionEpisode {
  readonly episodeId: string;
  readonly recordId?: string;
  readonly goal: string;
  readonly actions: readonly NormalizedActionToolStep[];
  readonly errors: readonly ActionErrorEvent[];
  readonly resolution?: string;
  readonly outcome: ActionEpisodeOutcome;
  readonly outcomeScore: number;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly totalDurationMs: number;
  readonly touchedFiles: readonly string[];
  readonly recalledPlaybookIds: readonly string[];
  readonly environmentContext?: string;
  readonly tags: readonly string[];
  readonly fingerprint: string;
  readonly tenant: {
    readonly scope: MemoryScope;
    readonly orgId?: string;
    readonly workspaceId?: string;
    readonly agentId?: string;
    readonly ownerId?: string;
    readonly sessionId?: string;
  };
}

/** Normalized single tool step with guaranteed 0-based `stepIndex` and redacted text fields. */
export interface NormalizedActionToolStep {
  readonly stepIndex: number;
  readonly tool: string;
  readonly argsSummary?: string;
  readonly touchedFiles: readonly string[];
  readonly durationMs: number;
  readonly status: "ok" | "error" | "skipped";
  readonly errorMessage?: string;
  readonly outputSummary?: string;
  readonly timestamp?: string;
}

/** Result returned when recording an ActionEpisode. */
export interface RecordActionEpisodeResult {
  readonly protocol: typeof OMEGA_LIVING_ACTION_LEDGER_PROTOCOL;
  readonly record: MemoryRecord;
  readonly episode: ActionEpisode;
  readonly deduplicated: boolean;
  readonly redactedFindingCount: number;
}

/** Filter options for listing chronological ActionEpisodes. */
export interface ListActionEpisodesOptions {
  readonly limit?: number;
  readonly outcome?: ActionEpisodeOutcome;
  readonly since?: string;
  readonly until?: string;
  readonly sessionId?: string;
  readonly tag?: string;
}

/** Error thrown when living memory tenancy validation fails closed. */
export class LivingTenantError extends Error {
  readonly code = "LIVING_TENANT_REQUIRED" as const;
  constructor(message: string) {
    super(message);
    this.name = "LivingTenantError";
  }
}

function cleanNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Validate and normalize a 5-ID tenant binding (fail-closed by default).
 * Never falls back to `"global"` unless explicitly requested with `strict: false`.
 */
export function resolveLivingTenant(binding: LivingTenantBinding): {
  readonly scope: MemoryScope;
  readonly identity: MemoryScopeIdentity;
  readonly recordFields: Pick<MemoryRecord, "scope" | "orgId" | "workspaceId" | "agentId" | "ownerId" | "sessionId">;
} {
  const orgId = cleanNonEmpty(binding.orgId);
  const workspaceId = cleanNonEmpty(binding.workspaceId);
  const agentId = cleanNonEmpty(binding.agentId);
  const ownerId = cleanNonEmpty(binding.ownerId);
  const sessionId = cleanNonEmpty(binding.sessionId);
  const strict = binding.strict !== false;

  if (strict && !orgId && !workspaceId && !agentId && !ownerId && !sessionId) {
    throw new LivingTenantError(
      "Living memory requires at least one tenant binding (orgId, workspaceId, agentId, ownerId, or sessionId)."
    );
  }

  let scope: MemoryScope;
  if (binding.scope !== undefined) {
    scope = binding.scope;
  } else if (workspaceId !== undefined) {
    scope = "workspace";
  } else if (ownerId !== undefined) {
    scope = "user";
  } else if (agentId !== undefined) {
    scope = "agent";
  } else if (orgId !== undefined) {
    scope = "org";
  } else if (sessionId !== undefined) {
    scope = "session";
  } else {
    scope = "global";
  }

  if (strict && scope === "global") {
    throw new LivingTenantError("Strict living memory refuses unscoped 'global' writes.");
  }
  if (scope === "org" && orgId === undefined) {
    throw new LivingTenantError("Scope 'org' requires orgId.");
  }
  if (scope === "workspace" && workspaceId === undefined) {
    throw new LivingTenantError("Scope 'workspace' requires workspaceId.");
  }
  if (scope === "agent" && agentId === undefined) {
    throw new LivingTenantError("Scope 'agent' requires agentId.");
  }
  if (scope === "user" && ownerId === undefined) {
    throw new LivingTenantError("Scope 'user' requires ownerId.");
  }
  if (scope === "session" && sessionId === undefined) {
    throw new LivingTenantError("Scope 'session' requires sessionId.");
  }

  const identity: MemoryScopeIdentity = {
    ...(orgId !== undefined ? { orgId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    ...(ownerId !== undefined ? { ownerId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {})
  };

  const recordFields: Pick<MemoryRecord, "scope" | "orgId" | "workspaceId" | "agentId" | "ownerId" | "sessionId"> = {
    scope,
    ...(orgId !== undefined ? { orgId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    ...(ownerId !== undefined ? { ownerId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {})
  };

  return { scope, identity, recordFields };
}

/**
 * Redact secrets and PII from any text using Omega's real write-path scanner.
 * Returns the clean text plus the count of redacted spans.
 */
export function redactLivingText(text: string): { readonly text: string; readonly findingsCount: number } {
  if (text.length === 0) return { text, findingsCount: 0 };
  const findings = scanSecretsAndPii(text);
  if (findings.length === 0) return { text, findingsCount: 0 };
  return {
    text: redactFindings(text, findings),
    findingsCount: findings.length
  };
}

/** Recursively redact all string values inside a JsonValue for safe storage. */
export function redactJsonValue(value: JsonValue): { readonly value: JsonValue; readonly findingsCount: number } {
  if (typeof value === "string") {
    const r = redactLivingText(value);
    return { value: r.text, findingsCount: r.findingsCount };
  }
  if (Array.isArray(value)) {
    let total = 0;
    const out: JsonValue[] = [];
    for (const item of value) {
      const r = redactJsonValue(item);
      total += r.findingsCount;
      out.push(r.value);
    }
    return { value: out, findingsCount: total };
  }
  if (value !== null && typeof value === "object") {
    let total = 0;
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) {
      const r = redactJsonValue(v);
      total += r.findingsCount;
      out[k] = r.value;
    }
    return { value: out, findingsCount: total };
  }
  return { value, findingsCount: 0 };
}

/** Default numeric outcome score when the caller does not specify one explicitly. */
function defaultOutcomeScore(outcome: ActionEpisodeOutcome): number {
  switch (outcome) {
    case "success":
      return 1.0;
    case "partial":
      return 0.55;
    case "failure":
      return 0.1;
    case "aborted":
      return 0.0;
  }
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(1, value));
}

function normalizeForHash(text: string): string {
  return text.toLowerCase().replace(/\s+/gu, " ").trim();
}

/** Compute deterministic SHA-256 fingerprint for an ActionEpisode trajectory. */
export function computeEpisodeFingerprint(input: {
  readonly goal: string;
  readonly actions: readonly NormalizedActionToolStep[];
  readonly resolution?: string;
  readonly outcome: ActionEpisodeOutcome;
  readonly errors: readonly ActionErrorEvent[];
}): string {
  const canonical = JSON.stringify({
    goal: normalizeForHash(input.goal),
    outcome: input.outcome,
    resolution: input.resolution !== undefined ? normalizeForHash(input.resolution) : "",
    actions: input.actions.map((a) => ({
      tool: normalizeForHash(a.tool),
      args: a.argsSummary !== undefined ? normalizeForHash(a.argsSummary) : "",
      status: a.status,
      files: [...a.touchedFiles].sort()
    })),
    errors: input.errors.map((e) => ({
      code: e.code ?? "",
      tool: e.tool ?? "",
      msg: normalizeForHash(e.message)
    }))
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 24);
}

/** Build a compact, retrieval-friendly textual rendering of an ActionEpisode. */
export function renderEpisodeSummaryText(episode: ActionEpisode): string {
  const lines: string[] = [];
  lines.push(`Action Episode [${episode.outcome.toUpperCase()} score=${episode.outcomeScore.toFixed(2)}]: ${episode.goal}`);
  if (episode.environmentContext !== undefined && episode.environmentContext.length > 0) {
    lines.push(`Context: ${episode.environmentContext}`);
  }
  if (episode.actions.length > 0) {
    const stepSummaries = episode.actions.map((step) => {
      const args = step.argsSummary ? `(${step.argsSummary})` : "";
      const err = step.errorMessage ? ` -> ERR: ${step.errorMessage}` : "";
      const files = step.touchedFiles.length > 0 ? ` [${step.touchedFiles.join(", ")}]` : "";
      return `${step.stepIndex + 1}. ${step.tool}${args} [${step.status}]${files}${err}`;
    });
    lines.push(`Steps: ${stepSummaries.join(" | ")}`);
  }
  if (episode.errors.length > 0) {
    const errText = episode.errors
      .map((e) => `${e.tool ? `${e.tool}: ` : ""}${e.code ? `[${e.code}] ` : ""}${e.message}`)
      .join("; ");
    lines.push(`Errors: ${errText}`);
  }
  if (episode.resolution !== undefined && episode.resolution.length > 0) {
    lines.push(`Verified Resolution: ${episode.resolution}`);
  }
  if (episode.touchedFiles.length > 0) {
    lines.push(`Files: ${episode.touchedFiles.join(", ")}`);
  }
  return lines.join("\n");
}

/** Extract a typed ActionEpisode from a stored `@omega/memory` MemoryRecord, if present. */
export function extractActionEpisodeFromRecord(record: MemoryRecord): ActionEpisode | undefined {
  const ingest = record.metadata?.["ingest"];
  const living =
    ingest !== null && typeof ingest === "object" && !Array.isArray(ingest)
      ? (ingest as Record<string, unknown>)["omegaLiving"]
      : undefined;
  if (living === null || typeof living !== "object" || Array.isArray(living)) return undefined;
  const obj = living as Record<string, unknown>;
  if (obj["kind"] !== "action_episode") return undefined;
  const raw = obj["episode"];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const ep = raw as unknown as ActionEpisode;
  if (typeof ep.episodeId !== "string" || typeof ep.goal !== "string" || !Array.isArray(ep.actions)) {
    return undefined;
  }
  return {
    ...ep,
    recordId: record.id
  };
}

function episodeToJsonObject(episode: ActionEpisode): JsonObject {
  return JSON.parse(JSON.stringify(episode)) as JsonObject;
}

/**
 * Governed Chronological Action Episode Ledger backed by any `@omega/memory` `MemoryStore`.
 */
export class ActionEpisodeLedger {
  private readonly rawStore: MemoryStore;
  private readonly scopedStore: MemoryStore;
  private readonly tenant: ReturnType<typeof resolveLivingTenant>;
  private readonly now: () => string;

  constructor(
    store: MemoryStore,
    tenant: LivingTenantBinding,
    options?: { readonly now?: () => string }
  ) {
    this.rawStore = store;
    this.tenant = resolveLivingTenant(tenant);
    this.scopedStore = createTenantScopedMemoryStore(store, this.tenant.identity);
    this.now = options?.now ?? (() => new Date().toISOString());
  }

  /** Record a chronological action trajectory with secret redaction and SHA-256 deduplication. */
  async recordEpisode(input: ActionEpisodeInput): Promise<RecordActionEpisodeResult> {
    const goalText = input.goal.trim();
    if (goalText.length === 0) {
      throw new TypeError("ActionEpisode goal must be a non-empty string.");
    }
    if (!Array.isArray(input.actions) || input.actions.length === 0) {
      throw new TypeError("ActionEpisode must contain at least one tool action step.");
    }

    let redactedFindingCount = 0;
    const redact = (value: string): string => {
      const r = redactLivingText(value);
      redactedFindingCount += r.findingsCount;
      return r.text;
    };

    const cleanGoal = redact(goalText);
    const cleanResolution = input.resolution !== undefined ? redact(input.resolution.trim()) : undefined;
    const cleanEnv = input.environmentContext !== undefined ? redact(input.environmentContext.trim()) : undefined;

    const touchedSet = new Set<string>();
    let totalDurationMs = 0;
    const normalizedActions: NormalizedActionToolStep[] = input.actions.map((step, idx) => {
      const files = (step.touchedFiles ?? [])
        .map((f: string) => redact(f.trim()))
        .filter((f: string) => f.length > 0);
      for (const f of files) touchedSet.add(f);
      const durationMs = typeof step.durationMs === "number" && Number.isFinite(step.durationMs) && step.durationMs >= 0
        ? Math.round(step.durationMs)
        : 0;
      totalDurationMs += durationMs;
      return {
        stepIndex: typeof step.stepIndex === "number" && Number.isInteger(step.stepIndex) && step.stepIndex >= 0 ? step.stepIndex : idx,
        tool: redact(step.tool.trim() || "unknown_tool"),
        ...(step.argsSummary !== undefined ? { argsSummary: redact(step.argsSummary) } : {}),
        touchedFiles: files,
        durationMs,
        status: step.status,
        ...(step.errorMessage !== undefined ? { errorMessage: redact(step.errorMessage) } : {}),
        ...(step.outputSummary !== undefined ? { outputSummary: redact(step.outputSummary) } : {}),
        ...(step.timestamp !== undefined ? { timestamp: step.timestamp } : {})
      };
    });

    const derivedErrors: ActionErrorEvent[] = [];
    if (input.errors !== undefined) {
      for (const err of input.errors) {
        derivedErrors.push({
          ...(err.code !== undefined ? { code: redact(err.code) } : {}),
          message: redact(err.message),
          ...(err.tool !== undefined ? { tool: redact(err.tool) } : {}),
          ...(err.stepIndex !== undefined ? { stepIndex: err.stepIndex } : {}),
          ...(err.recoveredByStepIndex !== undefined ? { recoveredByStepIndex: err.recoveredByStepIndex } : {}),
          ...(err.timestamp !== undefined ? { timestamp: err.timestamp } : {})
        });
      }
    }
    // Also promote inline step errors if not already captured in errors[]
    for (const step of normalizedActions) {
      if (step.status === "error" && step.errorMessage !== undefined) {
        const alreadyPresent = derivedErrors.some(
          (e) => e.stepIndex === step.stepIndex && e.message === step.errorMessage
        );
        if (!alreadyPresent) {
          const recoveredStep = normalizedActions.find(
            (later) => later.stepIndex > step.stepIndex && later.status === "ok"
          );
          derivedErrors.push({
            message: step.errorMessage,
            tool: step.tool,
            stepIndex: step.stepIndex,
            ...(recoveredStep !== undefined ? { recoveredByStepIndex: recoveredStep.stepIndex } : {}),
            ...(step.timestamp !== undefined ? { timestamp: step.timestamp } : {})
          });
        }
      }
    }

    const nowIso = this.now();
    const startedAt = input.startedAt ?? normalizedActions[0]?.timestamp ?? nowIso;
    const finishedAt = input.finishedAt ?? normalizedActions[normalizedActions.length - 1]?.timestamp ?? nowIso;
    const outcomeScore = clampScore(input.outcomeScore ?? defaultOutcomeScore(input.outcome));

    const fingerprint = computeEpisodeFingerprint({
      goal: cleanGoal,
      actions: normalizedActions,
      ...(cleanResolution !== undefined ? { resolution: cleanResolution } : {}),
      outcome: input.outcome,
      errors: derivedErrors
    });

    // Deduplicate against existing episodes visible to this tenant
    const existingRecords = await this.scopedStore.list(this.tenant.scope);
    for (const rec of existingRecords) {
      const existing = extractActionEpisodeFromRecord(rec);
      if (existing !== undefined && existing.fingerprint === fingerprint) {
        return {
          protocol: OMEGA_LIVING_ACTION_LEDGER_PROTOCOL,
          record: rec,
          episode: existing,
          deduplicated: true,
          redactedFindingCount
        };
      }
    }

    const episodeId = cleanNonEmpty(input.episodeId) ?? `ep_${fingerprint.slice(0, 12)}`;
    const sessionId = cleanNonEmpty(input.sessionId) ?? this.tenant.recordFields.sessionId;
    const customTags = (input.tags ?? []).map((t) => redact(t.trim())).filter((t) => t.length > 0);
    const mergedTags = Array.from(
      new Set([
        ACTION_EPISODE_TAG,
        `outcome:${input.outcome}`,
        ...(derivedErrors.length > 0 && input.outcome === "success" ? ["error-recovery"] : []),
        ...customTags
      ])
    );

    const episode: ActionEpisode = {
      episodeId,
      goal: cleanGoal,
      actions: normalizedActions,
      errors: derivedErrors,
      ...(cleanResolution !== undefined && cleanResolution.length > 0 ? { resolution: cleanResolution } : {}),
      outcome: input.outcome,
      outcomeScore,
      startedAt,
      finishedAt,
      totalDurationMs,
      touchedFiles: [...touchedSet].sort(),
      recalledPlaybookIds: [...(input.recalledPlaybookIds ?? [])],
      ...(cleanEnv !== undefined && cleanEnv.length > 0 ? { environmentContext: cleanEnv } : {}),
      tags: mergedTags,
      fingerprint,
      tenant: {
        scope: this.tenant.scope,
        ...(this.tenant.recordFields.orgId !== undefined ? { orgId: this.tenant.recordFields.orgId } : {}),
        ...(this.tenant.recordFields.workspaceId !== undefined ? { workspaceId: this.tenant.recordFields.workspaceId } : {}),
        ...(this.tenant.recordFields.agentId !== undefined ? { agentId: this.tenant.recordFields.agentId } : {}),
        ...(this.tenant.recordFields.ownerId !== undefined ? { ownerId: this.tenant.recordFields.ownerId } : {}),
        ...(sessionId !== undefined ? { sessionId } : {})
      }
    };

    const content = renderEpisodeSummaryText(episode);
    let cleanExtraMeta: JsonObject = {};
    if (input.metadata !== undefined) {
      const redactedMeta = redactJsonValue(input.metadata);
      redactedFindingCount += redactedMeta.findingsCount;
      cleanExtraMeta = redactedMeta.value as JsonObject;
    }

    const importance = input.outcome === "success"
      ? (derivedErrors.length > 0 ? 0.85 : 0.72)
      : input.outcome === "partial"
        ? 0.55
        : 0.65; // Failures with error signals are valuable to avoid repeating!

    const metadata: JsonObject = {
      ...cleanExtraMeta,
      ...(sessionId !== undefined ? { sessionId } : {}),
      source: {
        timestamp: finishedAt,
        protocol: OMEGA_LIVING_ACTION_LEDGER_PROTOCOL
      },
      ingest: {
        omegaLiving: {
          kind: "action_episode",
          version: 1,
          protocol: OMEGA_LIVING_ACTION_LEDGER_PROTOCOL,
          fingerprint,
          redactedFindingCount,
          episode: episodeToJsonObject(episode)
        }
      }
    };

    const saved = await this.scopedStore.put({
      kind: "episodic",
      ...this.tenant.recordFields,
      ...(this.tenant.scope === "session" && sessionId !== undefined ? { sessionId } : {}),
      content,
      tags: mergedTags,
      importance,
      metadata
    });

    const persistedEpisode: ActionEpisode = { ...episode, recordId: saved.id };
    return {
      protocol: OMEGA_LIVING_ACTION_LEDGER_PROTOCOL,
      record: saved,
      episode: persistedEpisode,
      deduplicated: false,
      redactedFindingCount
    };
  }

  /** List recorded ActionEpisodes in strict chronological order (oldest -> newest, or sliced to most recent N). */
  async listEpisodes(options?: ListActionEpisodesOptions): Promise<ActionEpisode[]> {
    const records = await this.scopedStore.list();
    let episodes: ActionEpisode[] = [];
    for (const rec of records) {
      const ep = extractActionEpisodeFromRecord(rec);
      if (ep === undefined) continue;
      if (options?.outcome !== undefined && ep.outcome !== options.outcome) continue;
      if (options?.sessionId !== undefined && ep.tenant.sessionId !== options.sessionId) continue;
      if (options?.tag !== undefined && !ep.tags.includes(options.tag)) continue;
      if (options?.since !== undefined && ep.startedAt < options.since) continue;
      if (options?.until !== undefined && ep.startedAt > options.until) continue;
      episodes.push(ep);
    }
    episodes.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.episodeId.localeCompare(b.episodeId));
    if (options?.limit !== undefined && options.limit >= 0 && episodes.length > options.limit) {
      episodes = episodes.slice(episodes.length - options.limit);
    }
    return episodes;
  }

  /** Search recorded ActionEpisodes using tenant-scoped Omega Memory retrieval. */
  async searchEpisodes(query: string, limit = 10): Promise<Array<{ readonly episode: ActionEpisode; readonly score: number }>> {
    const hits = await this.scopedStore.search({
      text: query,
      scopes: [this.tenant.scope],
      kinds: ["episodic"],
      tags: [ACTION_EPISODE_TAG],
      limit: Math.max(1, limit)
    });
    const results: Array<{ readonly episode: ActionEpisode; readonly score: number }> = [];
    for (const hit of hits) {
      const ep = extractActionEpisodeFromRecord(hit.record);
      if (ep !== undefined) {
        results.push({ episode: ep, score: hit.score });
      }
    }
    return results;
  }

  /**
   * Erase an ActionEpisode by recordId or episodeId, with its text in the store's change history. `true` when both are
   * confirmed gone; `false` when this tenant has no such episode or the erase was not confirmed, so call it again then.
   */
  async eraseEpisode(recordOrEpisodeId: string): Promise<boolean> {
    const erasures = await eraseOwnedMemories(this.rawStore, this.tenant.identity, (record) => {
      const episode = extractActionEpisodeFromRecord(record);
      return episode !== undefined && (record.id === recordOrEpisodeId || episode.episodeId === recordOrEpisodeId);
    });
    return erasures.length > 0 && erasures.every((entry) => entry.erased);
  }
}

/** Convenience functional helper to record one ActionEpisode. */
export async function recordActionEpisode(
  store: MemoryStore,
  tenant: LivingTenantBinding,
  input: ActionEpisodeInput,
  options?: { readonly now?: () => string }
): Promise<RecordActionEpisodeResult> {
  return new ActionEpisodeLedger(store, tenant, options).recordEpisode(input);
}

/** Convenience functional helper to list chronological ActionEpisodes. */
export async function listActionEpisodes(
  store: MemoryStore,
  tenant: LivingTenantBinding,
  options?: ListActionEpisodesOptions
): Promise<ActionEpisode[]> {
  return new ActionEpisodeLedger(store, tenant).listEpisodes(options);
}
