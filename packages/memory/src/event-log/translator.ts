/**
 * Versioned memory translator: the deterministic projection of a log into an agent's working
 * context. Output is a pure function of (events, config); ordering is by the persisted monotonic
 * `seq`, never wall-clock, so identical inputs serialize byte-identically.
 */

import { promotionDecisionAllowsPromotion, type OmegaMemoryScopeRef } from "../contracts.js";
import type { JsonObject } from "../types.js";
import {
  OMEGA_MEMORY_CONTEXT_VIEW_PROTOCOL,
  SCOPE_IDENTITY_FIELDS,
  type MemoryContentEventKind,
  type MemoryEvent,
  type MemoryEventSource,
  type MemoryTruthTier
} from "./types.js";
import { compact, isContentKind, requireScope, requiredConfigText } from "./validation.js";
import type { MemoryEventLog } from "./event-log.js";

/** How a translated view resolves which scopes' events it may see. */
export type ScopeInheritanceMode = "hierarchy" | "exact";

/** Configuration for {@link createMemoryTranslator}. */
export interface MemoryTranslatorConfig {
  /** Stable translator id (identifies the projection, appears in the view header). */
  readonly id: string;
  /** Translator version; same version + same log = identical output. */
  readonly version: string;
  /** The primary scope this view is built for. */
  readonly scope: OmegaMemoryScopeRef;
  /**
   * Additional broader "view roots". In `hierarchy` mode each is treated as an extra ancestor set;
   * in `exact` mode each is one more scope an event's `scope.id` and identity fields may match.
   *
   * @default []
   */
  readonly parentScopes?: readonly OmegaMemoryScopeRef[];
  /**
   * How a view decides which scopes it sees. `hierarchy` shows events whose scope contains the primary scope or
   * a parent scope. A broader scope counts as an ancestor when it has a subset of the identity fields, all
   * matching, so a narrow view inherits broader organization, workspace and agent memory while sibling scopes
   * stay hidden. `exact` shows only events whose `scope.id` equals the primary or a parent id, and whose set identity fields all match that scope's.
   *
   * @default "hierarchy"
   */
  readonly scopeInheritance?: ScopeInheritanceMode;
  /**
   * Include `claim` events that are not yet verified, labelled `unverified`.
   *
   * @default false
   */
  readonly includeUnverified?: boolean;
}

/** One projected memory entry in a {@link MemoryContextView}. */
export interface MemoryContextEntry {
  readonly eventId: string;
  readonly seq: number;
  readonly kind: MemoryContentEventKind;
  readonly tier: MemoryTruthTier;
  readonly scopeId: string;
  readonly recordedAt: string;
  readonly producerId: string;
  readonly source: MemoryEventSource;
  /** Content text; omitted when the entry is redacted. */
  readonly text?: string;
  /** Structured content; omitted when the entry is redacted. */
  readonly data?: JsonObject;
  /** True when a `redact` event removed this entry's content (existence + provenance are retained). */
  readonly redacted: boolean;
  /** Labels such as `unverified` (force-included claim) or `redacted`. */
  readonly labels: readonly string[];
  readonly groundTruthReceiptRef?: string;
  /** The promotion decision id that made this entry durable, when durable. */
  readonly promotionDecisionId?: string;
}

/** The deterministic projection of a log into an agent's working context. */
export interface MemoryContextView {
  readonly protocol: typeof OMEGA_MEMORY_CONTEXT_VIEW_PROTOCOL;
  readonly translatorId: string;
  readonly translatorVersion: string;
  readonly scopeId: string;
  readonly scopeInheritance: ScopeInheritanceMode;
  readonly includeUnverified: boolean;
  readonly entries: readonly MemoryContextEntry[];
}

/** A versioned, deterministic projection from a log to a context view. */
export interface MemoryTranslator {
  readonly id: string;
  readonly version: string;
  /** Project the given log into a context view. Pure: same log + same version = identical output. */
  translate(log: MemoryEventLog): MemoryContextView;
}

/**
 * Build a versioned, deterministic translator. Its `translate(log)` is a pure function of
 * (events, config): same log + same version = identical (and byte-identical serialized) output.
 */
export function createMemoryTranslator(config: MemoryTranslatorConfig): MemoryTranslator {
  const id = requiredConfigText(config.id, "translator.id");
  const version = requiredConfigText(config.version, "translator.version");
  const scope = requireScope(config.scope);
  const parentScopes = (config.parentScopes ?? []).map(requireScope);
  const includeUnverified = config.includeUnverified ?? false;
  const inheritance: ScopeInheritanceMode = config.scopeInheritance ?? "hierarchy";
  const exactScopes = [scope, ...parentScopes];

  const visible = (eventScope: OmegaMemoryScopeRef): boolean => {
    if (inheritance === "exact") {
      return exactScopes.some((ref) => ref.id === eventScope.id && scopeContains(eventScope, ref));
    }
    if (scopeContains(eventScope, scope)) {
      return true;
    }
    return parentScopes.some((parent) => scopeContains(eventScope, parent));
  };

  return {
    id,
    version,
    translate(log: MemoryEventLog): MemoryContextView {
      const events = [...log.list()].sort((a, b) => a.seq - b.seq);
      // Built ONCE per projection. Resolving each durable entry's decision id by re-scanning the log
      // made a translate O(durable x corpus) — the SDK's per-process `memory.read()` runs on the agent
      // hot path, so that quadratic sat in front of every turn. Same predicate, same append-order
      // "first effective promotion wins" answer; only the number of passes changes.
      const promotionByTarget = indexPromotions(events, log);
      const entries: MemoryContextEntry[] = [];
      for (const event of events) {
        if (!isContentKind(event.kind)) {
          continue;
        }
        if (log.isDeleted(event.id)) {
          continue;
        }
        if (!visible(event.scope)) {
          continue;
        }
        const tier = log.effectiveTier(event.id) ?? "unverified";
        const labels: string[] = [];
        if (event.kind === "claim" && tier === "unverified") {
          if (!includeUnverified) {
            continue;
          }
          labels.push("unverified");
        }
        const redacted = log.isRedacted(event.id);
        if (redacted) {
          labels.push("redacted");
        }
        entries.push(
          compact({
            eventId: event.id,
            seq: event.seq,
            kind: event.kind as MemoryContentEventKind,
            tier,
            scopeId: event.scope.id,
            recordedAt: event.recordedAt,
            producerId: event.producer.id,
            source: event.producer.source,
            text: redacted ? undefined : event.content?.text,
            data: redacted ? undefined : event.content?.data,
            redacted,
            labels,
            groundTruthReceiptRef: event.groundTruthReceiptRef,
            promotionDecisionId: tier === "durable" ? promotionByTarget.get(event.id) : undefined
          }) as MemoryContextEntry
        );
      }
      return {
        protocol: OMEGA_MEMORY_CONTEXT_VIEW_PROTOCOL,
        translatorId: id,
        translatorVersion: version,
        scopeId: scope.id,
        scopeInheritance: inheritance,
        includeUnverified,
        entries
      };
    }
  };
}

/**
 * Identity-field scope containment. `ancestor` contains `descendant` when every identity field the
 * ancestor sets is set to the same value on the descendant (a broader scope with a subset of the
 * fields is an ancestor); an identical `scope.id` contains only when no identity field the ancestor sets differs.
 *
 * ## Why an UNBOUND scope is not a global one
 *
 * Subsumption is decided by identity-field CONSTRAINTS, so a ref that declares none constrains
 * nothing and vacuously contains every scope in the log. That is the correct reading for a ref that
 * actually claims global authority (`scope: "global"`) — and a cross-tenant read leak for anything
 * else. Scope refs are minted from opaque ids all over the runtime (a conversation id, a managed
 * `memoryScope`, `syntheticScopeRef` in the gate's flat tree) and only need `id` + `scope` kind to be
 * valid ({@link requireScope}); such a ref names ONE bucket, it does not sit above the hierarchy.
 * Before this rule, a single unbound `session`/`agent`-kind event was visible in EVERY `hierarchy`
 * view — including the SDK's per-process `memory.read()` — no matter whose tenant it belonged to.
 *
 * So an ancestor that constrains NOTHING subsumes only when it declares itself `global`. Any other
 * unbound ref matches itself by id and nothing else. This can only NARROW what a view resolves
 * (fail-closed); it never admits a scope that identity-field subsumption already rejected.
 */
export function scopeContains(ancestor: OmegaMemoryScopeRef, descendant: OmegaMemoryScopeRef): boolean {
  // Two tenants can reuse one `scope.id`, so an equal id is NOT containment on its own: the identity
  // fields below still decide, and an equal id only lets an UNBOUND ref match its own bucket.
  const sameId = ancestor.id === descendant.id;
  let constrained = false;
  for (const field of SCOPE_IDENTITY_FIELDS) {
    const constraint = ownField(ancestor, field); // each ref's own fields: one only a prototype holds is absent (P-POLL B2)
    if (constraint === undefined) {
      continue;
    }
    constrained = true;
    if (ownField(descendant, field) !== constraint) {
      return false;
    }
  }
  // An unbound ref is an opaque bucket, not a root: it matches its own id, or every scope when it says it is global.
  return constrained || sameId || ancestor.scope === "global";
}

/**
 * Map each promoted event id to the decision id that made it durable: the FIRST promote event, in
 * append order, that carries a promoting decision and was not itself tombstoned. `events` is already
 * `seq`-sorted, so a single forward pass preserves the first-wins rule.
 */
function indexPromotions(events: readonly MemoryEvent[], log: MemoryEventLog): ReadonlyMap<string, string> {
  const byTarget = new Map<string, string>();
  for (const event of events) {
    if (
      event.kind !== "promote" ||
      event.targetEventId === undefined ||
      event.promotionDecision === undefined ||
      byTarget.has(event.targetEventId) ||
      !promotionDecisionAllowsPromotion(event.promotionDecision) ||
      log.isDeleted(event.id)
    ) {
      continue;
    }
    byTarget.set(event.targetEventId, event.promotionDecision.id);
  }
  return byTarget;
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { ownField } from "../internal/own-fields.js";

/**
 * Keep the events a reader of `scopes` may see by the `exact` rule: the event's `scope.id` equals the id of
 * one of `scopes`, and every identity field the event's scope sets has the same value in that scope
 * ({@link scopeContains}). Readers that select candidates by id alone (the managed service's `recall` and
 * the managed gate's `recall`) apply it, so an event another writer stored under a reused id with another
 * tenant's identity fields is never returned. Order is kept.
 */
export function eventsVisibleThroughScopes<T extends Pick<MemoryEvent, "scope">>(
  events: readonly T[],
  scopes: readonly OmegaMemoryScopeRef[]
): T[] {
  return events.filter((event) => scopes.some((ref) => ref.id === event.scope.id && scopeContains(event.scope, ref)));
}
