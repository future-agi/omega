/**
 * memory-layers.ts
 *
 * Protocol: `omega-memory-layers/v0`.
 *
 * LAYERED / SCOPED MEMORY: an agent's effective memory is a permission-gated
 * CASCADE over multiple scopes — private (per-agent), society (per-team), shared
 * (global/collective) — and the agent taps only the layers it is entitled to,
 * fail-closed.
 *
 * COMPOSE, NOT REIMPLEMENT:
 *   - `BrainMemoryBackend` (brain-memory.ts) — one instance per active scope;
 *     its `retrieve()` activation ranking is the merge sorter (not hand-rolled).
 *   - `CollectiveEvidenceGate` (collective-knowledge.ts) — the injected gate
 *     that governs promotion between scopes. The bias/evidence gate semantics
 *     from collective-knowledge.ts are reused for promote().
 *   - `BrainMemoryState` + `exportState/importState` (brain-memory.ts) — used
 *     for exact rollback on promote().
 *
 * Design invariants (Omega house style):
 *   - DEFAULT-OFF: constructing performs no writes.
 *   - DETERMINISTIC: injected clock + similarity; identical inputs → identical output.
 *   - FAIL-CLOSED: a scope an agent may not read is NEVER queried and NEVER returned.
 *   - exactOptionalPropertyTypes + noUncheckedIndexedAccess ON — conditional spreads,
 *     guarded indexing throughout.
 */

import { createId } from "./id.js";
import {
  BrainMemoryBackend,
  type BrainMemoryOptions,
  type BrainMemoryState
} from "./brain-memory.js";
import type { MemoryBackendHit, MemoryBackendItem } from "@omega/memory/machinery";
import type { CollectiveEvidenceGate } from "./collective-knowledge.js";
import type { JsonObject } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_MEMORY_LAYERS_PROTOCOL = "omega-memory-layers/v0" as const;

// ---------------------------------------------------------------------------
// MemoryLayer
// ---------------------------------------------------------------------------

/**
 * The three canonical scopes. The union is intentionally extensible; callers
 * may provide additional scope strings when constructing LayeredMemory.
 */
export type MemoryLayer = "private" | "society" | "shared";

// ---------------------------------------------------------------------------
// Agent context
// ---------------------------------------------------------------------------

/**
 * The calling agent's identity + membership context. Used for permission
 * checking on every retrieve/write/promote call.
 */
export interface AgentMemoryContext {
  /** The calling agent's id. */
  readonly agentId: string;
  /**
   * The society (team) this agent belongs to. An agent may only read the
   * "society" layer of its own society. Agents without a societyId cannot
   * read any society layer.
   */
  readonly societyId?: string;
  /**
   * The tenant this agent belongs to. Agents from different tenants must never
   * share a LayeredMemory; this field is validated for cross-tenant isolation
   * on the "shared" scope.
   */
  readonly tenantId?: string;
}

// ---------------------------------------------------------------------------
// Access policy
// ---------------------------------------------------------------------------

/**
 * Per-scope read/write permission bitmask. A scope not present in the policy
 * is treated as neither readable nor writable (fail-closed).
 */
export interface ScopePermissions {
  readonly read: boolean;
  readonly write: boolean;
}

/**
 * The access policy attached to a LayeredMemory instance. Describes, per scope,
 * whether the agent may read and/or write it. Additionally records which society
 * the agent belongs to (for cross-society isolation) and which tenant (for
 * cross-tenant isolation on the shared scope).
 *
 * NOTE: the policy is evaluated per-call against the provided AgentMemoryContext.
 * An agent NOT in the policy's society is denied the "society" scope even if it
 * appears in `scopes.society`.
 */
export interface LayeredMemoryPolicy {
  /**
   * Per-scope permissions map. Scopes absent from this map are denied
   * (fail-closed).
   */
  readonly scopes: Partial<Record<MemoryLayer, ScopePermissions>>;
  /**
   * The society this policy's owner belongs to. An agent calling retrieve/write
   * must supply a matching societyId to access the "society" scope.
   */
  readonly societyId?: string;
  /**
   * The tenant this policy's owner belongs to. The shared scope is fenced per
   * tenant: an agent from tenant A cannot read tenant B's shared records.
   */
  readonly tenantId?: string;
}

// ---------------------------------------------------------------------------
// Layered hit (tagged with sourceScope)
// ---------------------------------------------------------------------------

/**
 * A single memory hit from the cascade retrieve. Identical shape to
 * MemoryBackendHit but adds `sourceScope` to identify which scope it came from.
 */
export interface LayeredMemoryHit extends MemoryBackendHit {
  /** The scope this hit was retrieved from. */
  readonly sourceScope: MemoryLayer;
}

// ---------------------------------------------------------------------------
// Promote result (reversible)
// ---------------------------------------------------------------------------

/**
 * A rollback reference returned from `promote()`. Pass to `rollback()` to
 * restore the pre-promotion state of the affected scopes.
 */
export interface PromoteRollbackRef {
  readonly id: string;
  readonly recordId: string;
  readonly fromScope: MemoryLayer;
  readonly toScope: MemoryLayer;
  /** Full-state snapshot of the fromScope backend before promotion. */
  readonly fromScopeState: BrainMemoryState;
  /** Full-state snapshot of the toScope backend before promotion. */
  readonly toScopeState: BrainMemoryState;
}

/**
 * Result of a governed promote() call.
 */
export interface PromoteResult {
  /** Whether the promotion was approved and executed. */
  readonly promoted: boolean;
  /** If denied, a human-readable reason. */
  readonly reason?: string;
  /**
   * When promoted, the rollback reference that can restore the pre-promotion
   * state of both affected scopes.
   */
  readonly rollbackRef?: PromoteRollbackRef;
}

// ---------------------------------------------------------------------------
// LayeredMemory options
// ---------------------------------------------------------------------------

export interface LayeredMemoryOptions {
  /**
   * Options forwarded verbatim to each scope's BrainMemoryBackend (clock,
   * similarity, weights, tau, etc.). A single options object is shared across
   * all scope backends for determinism — all scopes use the same clock +
   * similarity port.
   */
  readonly backend?: BrainMemoryOptions;
  /**
   * The injected promotion gate (reuses collective-knowledge's evidence-gate
   * semantics). When omitted, all promotions are DENIED (fail-closed — no
   * unvetted knowledge climbs the hierarchy). When provided, the gate receives
   * the candidate item and decides whether to approve.
   */
  readonly promotionGate?: CollectiveEvidenceGate;
}

// ---------------------------------------------------------------------------
// LayeredMemory
// ---------------------------------------------------------------------------

/**
 * A permission-gated cascade over `private`, `society`, and `shared` scope
 * backends. Each scope is a separate BrainMemoryBackend; activation ranking
 * (retrieve → merge → re-rank) is delegated entirely to the brain-memory
 * activation function, not re-implemented here.
 */
export class LayeredMemory {
  readonly protocol = OMEGA_MEMORY_LAYERS_PROTOCOL;

  /** One brain-memory backend per scope. */
  private readonly scopeBackends = new Map<MemoryLayer, BrainMemoryBackend>();

  /** Rollback refs retained until consumed. */
  private readonly rollbackRefs = new Map<string, PromoteRollbackRef>();

  /** What each retained promotion left behind, to tell a rollback whether anything was written since. */
  private readonly promotions = new Map<string, { promotedId: string; afterFrom: string; afterTo: string }>();

  private readonly policy: LayeredMemoryPolicy;
  private readonly backendOptions: BrainMemoryOptions;
  private readonly promotionGate: CollectiveEvidenceGate | undefined;

  constructor(policy: LayeredMemoryPolicy, options: LayeredMemoryOptions = {}) {
    this.policy = policy;
    this.backendOptions = options.backend ?? {};
    this.promotionGate = options.promotionGate;

    // Pre-create a backend for every scope that has ANY permission in the policy
    // (either read or write). Scopes outside the policy never get a backend —
    // they cannot be queried or written.
    for (const [scope, perms] of Object.entries(policy.scopes) as [MemoryLayer, ScopePermissions][]) {
      if (perms !== undefined && (perms.read || perms.write)) {
        this.scopeBackends.set(scope, new BrainMemoryBackend(this.backendOptions));
      }
    }
  }

  // ---------------------------------------------------------------------------
  // retrieve — permission-gated cascade
  // ---------------------------------------------------------------------------

  /**
   * Permission-gated cascade retrieve. Queries only scopes the agent may read,
   * merges the hits, re-ranks by activation score (descending), and tags each
   * hit with its sourceScope. FAIL-CLOSED: a scope the agent may not read is
   * never queried and never returned.
   */
  async retrieve(
    query: string,
    agentCtx: AgentMemoryContext,
    k = 10
  ): Promise<LayeredMemoryHit[]> {
    const readableScopes = this.readableScopes(agentCtx);

    // Collect hits from every readable scope in parallel, then merge + re-rank.
    const allHits: LayeredMemoryHit[] = [];
    for (const scope of readableScopes) {
      const backend = this.scopeBackends.get(scope);
      if (backend === undefined) {
        // No backend for this scope (no permissions wired it up) — skip silently.
        continue;
      }
      const hits = await backend.retrieve(query, k);
      for (const hit of hits) {
        allHits.push({ ...hit, sourceScope: scope });
      }
    }

    // Re-rank the merged set by score (brain-memory activation), deterministic
    // tiebreak by id. Slice to k.
    allHits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    return allHits.slice(0, k);
  }

  // ---------------------------------------------------------------------------
  // write — fail-closed
  // ---------------------------------------------------------------------------

  /**
   * Write a memory record into the specified scope (defaults to "private").
   * FAIL-CLOSED: throws if the agent may not write the requested scope.
   *
   * @returns the canonical MemoryBackendItem record minted by the backend.
   */
  async write(
    item: MemoryBackendItem,
    agentCtx: AgentMemoryContext,
    scope: MemoryLayer = "private"
  ): Promise<{ readonly scope: MemoryLayer; readonly id: string }> {
    if (!this.canWrite(agentCtx, scope)) {
      throw new Error(
        `LayeredMemory: agent "${agentCtx.agentId}" is not permitted to write scope "${scope}".`
      );
    }

    const backend = this.requireBackend(scope);
    const record = await backend.store(item);
    return { scope, id: record.id };
  }

  // ---------------------------------------------------------------------------
  // promote — governed, reversible
  // ---------------------------------------------------------------------------

  /**
   * Governed promotion between scopes (private → society → shared). The
   * promotion must pass the injected evidence gate; if denied the record stays
   * in fromScope and other agents' scopes see no change. If approved, the
   * record is copied to toScope and a rollback ref is returned that restores
   * both scope backends to their pre-promotion state.
   *
   * FAIL-CLOSED: throws if the agent may not read fromScope or write toScope.
   */
  async promote(
    recordId: string,
    fromScope: MemoryLayer,
    toScope: MemoryLayer,
    agentCtx: AgentMemoryContext,
    metadata?: JsonObject
  ): Promise<PromoteResult> {
    // Permission fence: must be able to read fromScope and write toScope.
    if (!this.canRead(agentCtx, fromScope)) {
      throw new Error(
        `LayeredMemory: agent "${agentCtx.agentId}" cannot read scope "${fromScope}" for promotion.`
      );
    }
    if (!this.canWrite(agentCtx, toScope)) {
      throw new Error(
        `LayeredMemory: agent "${agentCtx.agentId}" cannot write scope "${toScope}" for promotion.`
      );
    }

    if (fromScope === toScope) {
      return { promoted: false, reason: `Cannot promote within scope "${fromScope}".` };
    }
    const fromBackend = this.requireBackend(fromScope);
    const toBackend = this.requireBackend(toScope);

    // Find the record in the fromScope backend. We need to retrieve it — the
    // brain backend doesn't expose a direct get-by-id, so we retrieve with a
    // broad query and locate by id.
    const candidateItem = this.findEntryContent(fromBackend, recordId);
    if (candidateItem === undefined) {
      return {
        promoted: false,
        reason: `Record "${recordId}" not found in scope "${fromScope}".`
      };
    }

    // Evidence gate — reuses collective-knowledge's gate semantics. If no gate
    // is injected, promotion is DENIED (fail-closed — unvetted knowledge never
    // climbs the hierarchy automatically).
    if (this.promotionGate === undefined) {
      return {
        promoted: false,
        reason: "No promotion gate configured; promotion denied (fail-closed)."
      };
    }

    const decision = this.promotionGate({
      kind: "insight",
      claim: candidateItem.content,
      provenance: {
        agentId: agentCtx.agentId,
        sourceExperience: `scope:${fromScope}:${recordId}`,
        at: new Date().toISOString(),
        ...(layerTenantId(agentCtx, "The agent memory context") !== undefined ? { tenantId: layerTenantId(agentCtx, "The agent memory context")! } : {}) // rule R
      },
      ...(metadata !== undefined ? { metadata } : {})
    } as Parameters<CollectiveEvidenceGate>[0]);

    if (!decision.endorse) {
      return {
        promoted: false,
        reason: decision.reason ?? "Promotion gate denied."
      };
    }

    // Promoting the same record twice would flood the target scope with copies.
    const promotedFrom = `${fromScope}:${recordId}`;
    if (toBackend.exportState().entries.some((entry) => entry.record.metadata?.["promotedFrom"] === promotedFrom)) {
      return { promoted: false, reason: `Record "${recordId}" is already promoted from "${fromScope}" to "${toScope}".` };
    }

    // Gate approved — capture full-state snapshots of BOTH backends for exact rollback.
    const fromScopeState = fromBackend.exportState();
    const toScopeState = toBackend.exportState();

    // Write the record into the toScope backend (no explicit id → backend mints one).
    const promoted = await toBackend.store({
      content: candidateItem.content,
      tags: candidateItem.tags,
      importance: candidateItem.importance,
      metadata: { ...(metadata ?? {}), promotedFrom }
    });

    // Build and persist the rollback ref.
    const rollbackRef: PromoteRollbackRef = {
      id: createId("mlyr_rb"),
      recordId,
      fromScope,
      toScope,
      fromScopeState,
      toScopeState
    };
    this.rollbackRefs.set(rollbackRef.id, rollbackRef);
    this.promotions.set(rollbackRef.id, {
      promotedId: promoted.id,
      afterFrom: JSON.stringify(fromBackend.exportState()),
      afterTo: JSON.stringify(toBackend.exportState())
    });

    return { promoted: true, rollbackRef };
  }

  // ---------------------------------------------------------------------------
  // rollback — restore pre-promotion state
  // ---------------------------------------------------------------------------

  /**
   * Undo a promotion using a rollback ref returned by promote(). When nothing was written to either scope since,
   * both scopes return to their exact pre-promotion state; when something was, only the promoted copy is removed
   * and those later writes survive. Single-use: consuming a ref removes it.
   * Returns false if the ref is unknown or already consumed.
   */
  async rollback(rollbackRefId: string): Promise<boolean> {
    const ref = this.rollbackRefs.get(rollbackRefId);
    if (ref === undefined) {
      return false;
    }
    const fromBackend = this.scopeBackends.get(ref.fromScope);
    const toBackend = this.scopeBackends.get(ref.toScope);
    const after = this.promotions.get(rollbackRefId);
    const untouched =
      after !== undefined &&
      (fromBackend === undefined || JSON.stringify(fromBackend.exportState()) === after.afterFrom) &&
      (toBackend === undefined || JSON.stringify(toBackend.exportState()) === after.afterTo);
    if (untouched) {
      // Nothing was written since the promotion: restore the exact pre-promotion state.
      fromBackend?.importState(ref.fromScopeState);
      toBackend?.importState(ref.toScopeState);
    } else if (toBackend !== undefined && after !== undefined) {
      // Other writes landed since: undo only the promoted copy, never wipe what others wrote.
      await toBackend.forget(after.promotedId);
    }
    this.rollbackRefs.delete(rollbackRefId);
    this.promotions.delete(rollbackRefId);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  /**
   * Determine which scopes the given agent may read.
   * Fail-closed: the "society" scope is only readable when the agent's societyId
   * matches the policy's societyId. The "shared" scope is only readable when the
   * agent's tenantId matches the policy's tenantId (or both are undefined).
   */
  private readableScopes(agentCtx: AgentMemoryContext): MemoryLayer[] {
    const result: MemoryLayer[] = [];
    for (const [scope, perms] of Object.entries(this.policy.scopes) as [MemoryLayer, ScopePermissions | undefined][]) {
      if (perms === undefined || !ownField(perms, "read")) continue; // the policy's own flags (P-POLL B2)
      if (!this.scopeIdentityCheck(agentCtx, scope)) continue;
      result.push(scope);
    }
    return result;
  }

  private canRead(agentCtx: AgentMemoryContext, scope: MemoryLayer): boolean {
    const perms = ownField(this.policy.scopes, scope); // a scope the policy names itself, with its own flags (P-POLL B2)
    if (perms === undefined || !ownField(perms, "read")) return false;
    return this.scopeIdentityCheck(agentCtx, scope);
  }

  private canWrite(agentCtx: AgentMemoryContext, scope: MemoryLayer): boolean {
    const perms = ownField(this.policy.scopes, scope); // a scope the policy names itself, with its own flags (P-POLL B2)
    if (perms === undefined || !ownField(perms, "write")) return false;
    return this.scopeIdentityCheck(agentCtx, scope);
  }

  /**
   * Cross-scope identity check:
   *   - "private": always passes (no extra identity constraint; the backend itself
   *     is scoped to this LayeredMemory instance and the agent's context).
   *   - "society": passes only when agentCtx.societyId === policy.societyId.
   *   - "shared": passes only when agentCtx.tenantId === policy.tenantId
   *     (both undefined counts as same tenant).
   */
  private scopeIdentityCheck(agentCtx: AgentMemoryContext, scope: MemoryLayer): boolean {
    if (scope === "society") {
      // Cross-society isolation: must be in the same society as the policy owner. Own ids only on both sides (P-POLL B2).
      return ownField(agentCtx, "societyId") !== undefined &&
        ownField(this.policy, "societyId") !== undefined &&
        ownField(agentCtx, "societyId") === ownField(this.policy, "societyId");
    }
    if (scope === "shared") {
      // Cross-tenant isolation: must be in the same tenant (or both unset). Own ids only on both sides (P-POLL B2).
      return layerTenantId(agentCtx, "The agent memory context") === layerTenantId(this.policy, "The layered memory policy"); // rule R
    }
    // "private" — no extra check.
    return true;
  }

  private requireBackend(scope: MemoryLayer): BrainMemoryBackend {
    const b = this.scopeBackends.get(scope);
    if (b === undefined) {
      // Create the backend on-demand if the scope has at least one permission
      // (handles scopes wired in after construction — rare but supported).
      const fresh = new BrainMemoryBackend(this.backendOptions);
      this.scopeBackends.set(scope, fresh);
      return fresh;
    }
    return b;
  }

  /**
   * Locate a stored entry's surface fields by id from a backend. Since
   * BrainMemoryBackend doesn't expose a direct getById, we retrieve with a
   * broad empty query (all items score above tau=0 if any activation is present)
   * and then re-retrieve with a k large enough to cover the full store. For test
   * scenarios this is fine and not a public API surface.
   *
   * Implementation: we expose BrainMemoryBackend.exportState() which carries
   * every entry's record exactly.
   */
  private findEntryContent(
    backend: BrainMemoryBackend,
    recordId: string
  ): { content: string; tags: readonly string[]; importance: number } | undefined {
    const state = backend.exportState();
    for (const entry of state.entries) {
      if (entry.record.id === recordId) {
        return {
          content: entry.record.content,
          tags: [...entry.record.tags],
          importance: entry.record.importance
        };
      }
    }
    return undefined;
  }

  /**
   * Expose the backend for a given scope (primarily for testing / diagnostics).
   * Returns undefined if no backend is wired for that scope.
   */
  scopeBackend(scope: MemoryLayer): BrainMemoryBackend | undefined {
    return this.scopeBackends.get(scope);
  }
}

// ---------------------------------------------------------------------------
// Factory helper
// ---------------------------------------------------------------------------

/**
 * Convenience factory: builds a LayeredMemory with a given policy and options.
 * Equivalent to `new LayeredMemory(policy, options)` but aligns with the
 * Omega functional-factory idiom used across collective-knowledge.ts etc.
 */
export function createLayeredMemory(
  policy: LayeredMemoryPolicy,
  options: LayeredMemoryOptions = {}
): LayeredMemory {
  return new LayeredMemory(policy, options);
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { ownField } from "./own-fields.js";
// Lead ruling 318 (PPOLL-DECLARED-c, Q4): the tenant a shared layer and a promotion's provenance are bound to, by rule R.
import { restrictingField } from "./declared-field.js";
/**
 * The `tenantId` an agent's memory context or a layered memory policy names, by `restrictingField`'s rule (declared-field.ts,
 * rule R of lead ruling 192). Absent, the `shared` layer admits an agent of no tenant to a policy of no tenant, and a
 * promotion's provenance names no tenant, so an id only a Proxy's traps answer is refused with a `TypeError` that names
 * `holder` and the field, never read as absent (lead ruling 318, on ruling 249). Plain objects read as `ownField` read them.
 */
function layerTenantId(value: object, holder: string): string | undefined { return restrictingField(value, "tenantId", holder) as string | undefined; }
