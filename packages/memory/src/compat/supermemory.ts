/**
 * Drop-In Supermemory Compat Layer (`@omega/memory/compat/supermemory`).
 *
 * Exposes a clean Supermemory-shaped API:
 *   - `add({ content, containerTag, customId?, metadata? })`
 *   - `search({ q, containerTag?, containerTags?, limit?, threshold? })`
 *   - `profile({ containerTag, q?, limit? })` -> `{ profile: { static, dynamic }, searchResults }`
 *   - `forget({ id, containerTag })` / `forgetAll({ containerTag })` -> erase the memory and its text in the change history
 *
 * Security & Governance upgrades over raw Supermemory:
 *   - Maps every `containerTag` cleanly onto strict Omega 5-ID tenant bindings (`orgId` + `workspaceId` / `ownerId`)
 *     with fail-closed isolation (zero cross-container leakage!).
 *   - Mandatory write-path secret/credential redaction (`scanSecretsAndPii` + `redactFindings`).
 *   - `forget` answers `erased: true` only when the record and its text in the change history are confirmed gone.
 */

import { DEFAULT_RECALL_RETRIEVAL } from "../default-recall-retrieval.js";
import { redactJsonValue, redactLivingText, resolveLivingTenant, type LivingTenantBinding } from "../living/action-ledger.js";
import { buildLivingProfile } from "../living/living-brief.js";
import { supersededMemoryIds } from "../memory-supersession.js";
import { CRYPTOGRAPHIC_ERASURE, eraseOwnedMemories, unfinishedErasures, type MemoryErasureUnfinished, type OwnedMemoryErasure } from "../memory-owned-erasure.js";
import { createTenantScopedMemoryStore } from "../memory-tenant-scoped-store.js";
import type { MemoryStore } from "../stores/memory.js";
import type { JsonObject, MemoryKind, MemoryRecord, MemoryRetrievalPolicy } from "../types.js";

/** Protocol identifier for Supermemory compat responses. */
export const OMEGA_SUPERMEMORY_COMPAT_PROTOCOL = "omega-compat-supermemory/v1" as const;

/** Tag prefix stamped on records ingested through `SupermemoryCompat`. */
export const SUPERMEMORY_CONTAINER_TAG_PREFIX = "supermemory:container:" as const;

/** Constructor options for `SupermemoryCompat`. */
export interface SupermemoryCompatOptions {
  /** Base organization ID bound to all containerTags (fail-closed default: `"supermemory-org"`). */
  readonly orgId?: string;
  /** Optional agent ID stamped on container bindings. */
  readonly agentId?: string;
  /** Optional custom clock for deterministic tests. */
  readonly now?: () => string;
}

/** Input for `SupermemoryCompat.add()`. */
export interface SupermemoryAddInput {
  readonly content: string;
  readonly containerTag: string;
  readonly customId?: string;
  readonly kind?: MemoryKind;
  readonly metadata?: JsonObject;
  readonly tags?: readonly string[];
  readonly importance?: number;
}

/** Response from `SupermemoryCompat.add()`. */
export interface SupermemoryAddResult {
  readonly id: string;
  readonly status: "stored";
  readonly containerTag: string;
  readonly customId?: string;
  readonly content: string;
  readonly redactedFindingCount: number;
  readonly createdAt: string;
}

/** Input for `SupermemoryCompat.search()`. */
export interface SupermemorySearchInput {
  readonly q: string;
  readonly containerTag?: string;
  readonly containerTags?: readonly string[];
  readonly limit?: number;
  readonly threshold?: number;
  readonly retrieval?: MemoryRetrievalPolicy;
}

/** Single ranked result returned by `SupermemoryCompat.search()` and `profile()`. */
export interface SupermemorySearchResult {
  readonly id: string;
  readonly memory: string;
  readonly score: number;
  readonly containerTag: string;
  readonly metadata: JsonObject;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Response from `SupermemoryCompat.search()`. */
export interface SupermemorySearchResponse {
  readonly results: readonly SupermemorySearchResult[];
  readonly total: number;
  readonly containerTags: readonly string[];
}

/** Input for `SupermemoryCompat.profile()`. */
export interface SupermemoryProfileInput {
  readonly containerTag: string;
  readonly q?: string;
  readonly limit?: number;
  readonly threshold?: number;
}

/** Supermemory-shaped `profile()` response: Static + Dynamic profile plus optional query searchResults. */
export interface SupermemoryProfileResponse {
  readonly containerTag: string;
  readonly profile: {
    readonly static: readonly string[];
    readonly dynamic: readonly string[];
  };
  readonly searchResults: readonly SupermemorySearchResult[];
}

/** Input for `SupermemoryCompat.forget()`. */
export interface SupermemoryForgetInput {
  readonly id: string;
  readonly containerTag: string;
}

/** Response from `SupermemoryCompat.forget()` / `forgetAll()`. */
export interface SupermemoryForgetResult {
  /** `true` when memories were erased and none was left unfinished: record and change history are both confirmed. */
  readonly erased: boolean;
  /** How many memories were erased, each with its text in the change history. */
  readonly erasedCount: number;
  readonly containerTag: string;
  /** Always `false`: an erase removes the text and destroys no key. Read `erased` and `verified`. */
  readonly cryptographicErasure: boolean;
  /** `erased`, and no remote copy and no other memory of the container is known to hold the text. */
  readonly verified?: boolean;
  /** Why `verified` is `false` although memories were found: the first reason, with no text of a memory. */
  readonly reason?: string;
  /** The memories whose erase was not confirmed, one by one. Absent when there are none. */
  readonly unfinished?: readonly MemoryErasureUnfinished[];
}

/** Validate and normalize a Supermemory `containerTag` (fail-closed). */
function normalizeContainerTag(tag: unknown): string {
  if (typeof tag !== "string") {
    throw new TypeError("Supermemory containerTag must be a non-empty string.");
  }
  const trimmed = tag.trim();
  if (trimmed.length === 0 || trimmed.length > 128) {
    throw new TypeError("Supermemory containerTag must be 1-128 characters.");
  }
  if (/[\r\n\0]/u.test(trimmed)) {
    throw new TypeError("Supermemory containerTag must not contain control characters.");
  }
  return trimmed;
}

/** Map a Supermemory `containerTag` deterministically onto a strict Omega tenant binding. */
export function supermemoryContainerToTenant(
  containerTag: string,
  options?: { readonly orgId?: string; readonly agentId?: string }
): LivingTenantBinding {
  const cleanTag = normalizeContainerTag(containerTag);
  const orgId = (options?.orgId ?? "omega-supermemory").trim() || "omega-supermemory";
  return {
    scope: "workspace",
    orgId,
    workspaceId: `sm_${cleanTag}`,
    ownerId: `sm_owner_${cleanTag}`,
    ...(options?.agentId !== undefined ? { agentId: options.agentId } : {}),
    strict: true
  };
}

function recordToSearchResult(
  record: MemoryRecord,
  score: number,
  fallbackContainerTag: string
): SupermemorySearchResult {
  const ingest = record.metadata?.["ingest"];
  const metaTag =
    ingest !== null && typeof ingest === "object" && !Array.isArray(ingest)
      ? (ingest as Record<string, unknown>)["containerTag"]
      : undefined;
  const containerTag = typeof metaTag === "string" ? metaTag : fallbackContainerTag;
  return {
    id: record.id,
    memory: record.content,
    score: Math.round(score * 10_000) / 10_000,
    containerTag,
    metadata: structuredClone(record.metadata ?? {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  };
}

/**
 * Drop-in Supermemory-compatible client backed directly by governed `@omega/memory`.
 */
export class SupermemoryCompat {
  private readonly store: MemoryStore;
  private readonly orgId: string;
  private readonly agentId?: string;
  private readonly now: () => string;

  constructor(store: MemoryStore, options?: SupermemoryCompatOptions) {
    this.store = store;
    this.orgId = (options?.orgId ?? "omega-supermemory").trim() || "omega-supermemory";
    if (options?.agentId !== undefined) this.agentId = options.agentId;
    this.now = options?.now ?? (() => new Date().toISOString());
  }

  private tenantFor(containerTag: string): LivingTenantBinding {
    return supermemoryContainerToTenant(containerTag, {
      orgId: this.orgId,
      ...(this.agentId !== undefined ? { agentId: this.agentId } : {})
    });
  }

  /** Store a memory strictly scoped to `containerTag` with automatic secret redaction. */
  async add(input: SupermemoryAddInput): Promise<SupermemoryAddResult> {
    if (typeof input.content !== "string" || input.content.trim().length === 0) {
      throw new TypeError("Supermemory add() requires non-empty string content.");
    }
    const containerTag = normalizeContainerTag(input.containerTag);
    const tenant = this.tenantFor(containerTag);
    const resolved = resolveLivingTenant(tenant);
    const scoped = createTenantScopedMemoryStore(this.store, resolved.identity);

    const cleanContent = redactLivingText(input.content.trim());
    let redactedFindingCount = cleanContent.findingsCount;

    let cleanMeta: JsonObject = {};
    if (input.metadata !== undefined) {
      const r = redactJsonValue(input.metadata);
      redactedFindingCount += r.findingsCount;
      cleanMeta = r.value as JsonObject;
    }

    const nowIso = this.now();
    const saved = await scoped.put({
      kind: input.kind ?? "semantic",
      ...resolved.recordFields,
      content: cleanContent.text,
      tags: Array.from(
        new Set([
          `${SUPERMEMORY_CONTAINER_TAG_PREFIX}${containerTag}`,
          ...(input.tags ?? [])
        ])
      ),
      importance: input.importance ?? 0.7,
      metadata: {
        ...cleanMeta,
        ingest: {
          containerTag,
          ...(input.customId !== undefined ? { customId: input.customId } : {})
        },
        source: {
          timestamp: nowIso,
          protocol: OMEGA_SUPERMEMORY_COMPAT_PROTOCOL
        }
      }
    });

    return {
      id: saved.id,
      status: "stored",
      containerTag,
      ...(input.customId !== undefined ? { customId: input.customId } : {}),
      content: saved.content,
      redactedFindingCount,
      createdAt: saved.createdAt
    };
  }

  /** Search strictly within one or more declared `containerTag`(s). Fails closed if none provided. */
  async search(input: SupermemorySearchInput): Promise<SupermemorySearchResponse> {
    if (typeof input.q !== "string" || input.q.trim().length === 0) {
      throw new TypeError("Supermemory search() requires a non-empty query string 'q'.");
    }
    const rawTags: string[] = [];
    if (input.containerTag !== undefined) rawTags.push(normalizeContainerTag(input.containerTag));
    if (input.containerTags !== undefined) {
      for (const t of input.containerTags) rawTags.push(normalizeContainerTag(t));
    }
    const containerTags = Array.from(new Set(rawTags));
    if (containerTags.length === 0) {
      throw new TypeError("Supermemory search() requires containerTag or containerTags (fail-closed isolation).");
    }

    const limit = Math.max(1, input.limit ?? 10);
    const threshold = input.threshold ?? 0;
    const retrieval: MemoryRetrievalPolicy = input.retrieval ?? { ...DEFAULT_RECALL_RETRIEVAL };

    const merged: SupermemorySearchResult[] = [];
    for (const tag of containerTags) {
      const tenant = this.tenantFor(tag);
      const resolved = resolveLivingTenant(tenant);
      const scoped = createTenantScopedMemoryStore(this.store, resolved.identity);
      const hits = await scoped.search({
        text: input.q.trim(),
        scopes: [resolved.scope],
        retrieval,
        limit
      });
      const visibleAll = await scoped.list();
      const hidden = supersededMemoryIds(visibleAll);
      for (const hit of hits) {
        if (hidden.has(hit.record.id)) continue;
        if (hit.score < threshold) continue;
        merged.push(recordToSearchResult(hit.record, hit.score, tag));
      }
    }

    merged.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));
    const sliced = merged.slice(0, limit);
    return {
      results: sliced,
      total: sliced.length,
      containerTags
    };
  }

  /**
   * Build Supermemory-shaped Static + Dynamic profile for `containerTag`, optionally paired
   * with semantic `searchResults` when `q` is provided!
   */
  async profile(input: SupermemoryProfileInput): Promise<SupermemoryProfileResponse> {
    const containerTag = normalizeContainerTag(input.containerTag);
    const tenant = this.tenantFor(containerTag);
    const livingProfile = await buildLivingProfile(this.store, tenant, {
      ...(input.q !== undefined ? { query: input.q } : {}),
      now: this.now
    });

    let searchResults: readonly SupermemorySearchResult[] = [];
    if (typeof input.q === "string" && input.q.trim().length > 0) {
      const searched = await this.search({
        q: input.q,
        containerTag,
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.threshold !== undefined ? { threshold: input.threshold } : {})
      });
      searchResults = searched.results;
    }

    return {
      containerTag,
      profile: {
        static: livingProfile.static,
        dynamic: livingProfile.dynamic
      },
      searchResults
    };
  }

  /**
   * Erase one memory by ID strictly within `containerTag`, with its text in the change history. An unknown id and another
   * container's read the same: `erased: false`.
   */
  async forget(input: SupermemoryForgetInput): Promise<SupermemoryForgetResult> {
    const containerTag = normalizeContainerTag(input.containerTag);
    if (typeof input.id !== "string" || input.id.trim().length === 0) {
      throw new TypeError("Supermemory forget() requires a non-empty record id.");
    }
    const { identity } = resolveLivingTenant(this.tenantFor(containerTag));
    return forgetResult(containerTag, await eraseOwnedMemories(this.store, identity, [input.id]));
  }

  /** Erase ALL memories strictly within `containerTag`, with their text in the change history. */
  async forgetAll(input: { readonly containerTag: string }): Promise<SupermemoryForgetResult> {
    const containerTag = normalizeContainerTag(input.containerTag);
    const { identity } = resolveLivingTenant(this.tenantFor(containerTag));
    return forgetResult(containerTag, await eraseOwnedMemories(this.store, identity, () => true));
  }
}

function forgetResult(containerTag: string, erasures: readonly OwnedMemoryErasure[]): SupermemoryForgetResult {
  const unfinished = unfinishedErasures(erasures), reason = erasures.find((entry) => !entry.verified)?.reason;
  return {
    erased: erasures.length > 0 && unfinished.length === 0,
    erasedCount: erasures.length - unfinished.length,
    containerTag,
    cryptographicErasure: CRYPTOGRAPHIC_ERASURE,
    verified: erasures.length > 0 && erasures.every((entry) => entry.verified),
    ...(reason !== undefined ? { reason } : {}),
    ...(unfinished.length > 0 ? { unfinished } : {})
  };
}
