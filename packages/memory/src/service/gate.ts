/**
 * The managed-agent memory GATE: the ACL chokepoint on the agent hot path (Phase 18 / P-C4).
 *
 * The Phase 18 {@link ManagedMemoryService} ACLs the operator/console admin plane, but a live managed
 * agent's own reads and writes never passed through it — they hit the raw event log, so a grant/revoke
 * was bookkeeping the runtime never honored. This gate closes that: it is a narrow surface the managed
 * task drive routes an agent's memory READ and WRITE through, so
 *
 *   - a WRITE is denied unless the writing principal holds `write` (or `consolidate`) on its scope, and
 *   - a RECALL is denied unless the principal holds `read` on its scope, AND the recall is bounded +
 *     decay-ranked (it packs under a token budget through the read path, never an unbounded seq dump).
 *
 * It reuses the REAL primitives — {@link createMemoryAcl} for grant/revoke/evaluate and `packContext`
 * for the bounded read — over a {@link createGateScopeTree} node space. That tree is HIERARCHICAL for
 * scope ids shaped as a canonical `kind:id/...` path (the same addressing the admin service uses), so an
 * inherited org/team→member→agent grant configured up the tree actually bites on the agent's write/recall
 * hot path; an opaque scope id stays its own flat root (byte-identical to before), so an arbitrary managed
 * `memoryScope` still works unchanged. A revoke up the tree removes the grant and the next read/write
 * fails closed. Provenance cannot be spoofed: the stored event's `producer.id` is forced to the
 * ACL-checked principal.
 *
 * Reinforcement: recalled memory that PROVES OUT re-earns freshness. The gate holds a per-event validated-use
 * tally ({@link createMemoryUsageTally}); a host calls {@link ManagedMemoryGate.recordValidatedUse} when a
 * recalled memory is validated/cited, and the tally is threaded into the recall's decay computation so the
 * spaced-repetition boost is no longer dead. With nothing recorded, recall is byte-identical to before.
 */

import type { OmegaMemoryScopeRef } from "../contracts.js";
import {
  eventsVisibleThroughScopes, type MemoryContentEventKind,
  type MemoryEvent,
  type MemoryEventContent,
  type MemoryEventLog,
  type MemoryEventProducerInput,
  type MemoryEventSource
} from "../event-log/index.js";
import {
  DEFAULT_RECALL_TOKEN_BUDGET,
  packContextWithRecall,
  selectPackCandidatesFrom,
  type MemoryDecayConfig,
  type MemoryPackedContext
} from "../read/index.js";
import { type MemoryEmbedder } from "../embedding.js";
import type { MemoryRetrievalStrategyRequest } from "../strategy/types.js";
import { createMemoryGraphIndex, type MemoryGraphIndex } from "../graph/graph.js";
import { memoryEventGraphSources } from "../graph/sources.js";
import { nowIso } from "../internal/id.js";
import { createMemoryWriteGate } from "../guards/gate.js";
import { createMemoryAcl, type MemoryAcl } from "./acl.js";
import { fail } from "./errors.js";
import { assertGateScopeBinding, bindGateScope, createGateScopeTree, gateScopeMismatch, type GateScopeTree } from "./gate-scope-tree.js";
import type { ManagedMemoryService } from "./service.js";
import { createMemoryUsageTally, type MemoryUsageTally } from "./usage-tally.js";
import {
  type MemoryAccessDecision,
  type MemoryGrant,
  type MemoryRight
} from "./types.js";

/** A gate write: content plus the principal that must be ACL-authorized for it. Scope + producer id are forced. */
export interface ManagedMemoryGateWriteInput {
  /**
   * The principal performing the write. It must hold `write` on `scope` (`consolidate` for a `consolidate`
   * write), and it is always stored as the producer id.
   */
  readonly principalId: string;
  /** The scope the memory belongs to (the ACL node key). */
  readonly scope: OmegaMemoryScopeRef;
  /**
   * Event kind. `observe`, `claim` and `lesson` need the `write` right; `consolidate` needs `consolidate`.
   *
   * @default "observe"
   */
  readonly kind?: MemoryContentEventKind;
  /** The memory to store: natural-language `text`, structured JSON `data`, or both. */
  readonly content: MemoryEventContent;
  /** Free-form labels stored on the event. */
  readonly tags?: readonly string[];
  /**
   * Reference to a verifier receipt that backs this memory. Until the event is promoted, it then counts as
   * executed evidence, which carries a higher base weight in decay ranking than an observation or an unverified
   * claim.
   */
  readonly groundTruthReceiptRef?: string;
  /**
   * Producer details (name, source, process id, agent id) stored on the event. Its `id` is always replaced with
   * `principalId`, so provenance cannot be spoofed.
   */
  readonly producer?: MemoryEventProducerInput;
  /**
   * Provenance source, used when `producer` does not name one.
   *
   * @default "runtime"
   */
  readonly source?: MemoryEventSource;
}

/** A gate recall: bounded, decay-ranked read of a scope, gated on the principal's `read` right. */
export interface ManagedMemoryGateRecallInput {
  /** The principal performing the read. It must hold `read` on `scope`. */
  readonly principalId: string;
  /** The scope to recall (the ACL node key). */
  readonly scope: OmegaMemoryScopeRef;
  /** Token budget for the returned pack. Defaults to the gate's `defaultTokenBudget`, which is 2048 unless set. */
  readonly tokenBudget?: number;
  /** The instant decay is evaluated at, as an ISO-8601 timestamp. Defaults to the gate's clock. */
  readonly now?: string;
  /**
   * Score below which a candidate is dropped as `stale` instead of packed. The default 0 only reorders
   * candidates; set a floor to hide weak ones.
   *
   * @default 0
   */
  readonly staleScoreFloor?: number;
  /**
   * Overrides for the decay law: half-lives per truth tier, evidence weights and the access boost. Fields you
   * leave out keep their defaults.
   */
  readonly decay?: MemoryDecayConfig;
  /**
   * The recall query. When set and the gate has an embedder, candidates are re-ranked by a blend of cosine
   * relevance to `q` and decay. Without `q` or an embedder, candidates are ranked by decay alone.
   */
  readonly q?: string;
  /**
   * Override for the named retrieval strategy applied to `q`.
   *
   * When omitted, `"auto"` applies: the query's shape selects one of five named strategies, which sets the
   * graph walk's depth and weight and is reported on the returned pack. `"off"` uses the single composed
   * ranking and leaves the report off the pack; a literal name pins one strategy. Use it to hold a ranking
   * still, for example when replaying an archived run.
   */
  readonly strategy?: MemoryRetrievalStrategyRequest;
}

/** The narrow ACL + bounded-read surface the managed drive routes an agent's memory through. */
export interface ManagedMemoryGate {
  /**
   * Whether this gate evaluates policy from the durable managed-memory service or its compatibility-local ACL.
   * Managed-agent boot uses this to avoid re-granting a persisted administrative revocation after a restart.
   */
  readonly policyAuthority: "managed-service" | "gate-local";
  /** Register a scope as an ACL node bound to this ref's identity fields (idempotent; a ref that differs throws). */
  ensureScope(scope: OmegaMemoryScopeRef): void;
  /**
   * Operator/host policy: grant rights to a principal on a scope. Rights union; latest `inherited` wins.
   * With `inherited: true` on an ancestor (hierarchy-path) scope, the grant reaches every descendant scope
   * — the same filesystem-inheritance the admin service applies, now enforced on the agent hot path.
   */
  grant(
    scope: OmegaMemoryScopeRef | string,
    principalId: string,
    rights: readonly MemoryRight[],
    options?: { readonly grantedBy?: string; readonly inherited?: boolean }
  ): MemoryGrant;
  /** Operator/host policy: revoke named rights (or all) for a principal on a scope. */
  revoke(scope: OmegaMemoryScopeRef | string, principalId: string, rights?: readonly MemoryRight[]): void;
  /** Decide whether a principal may exercise a right at a scope; fail-closed. */
  evaluate(principalId: string, scope: OmegaMemoryScopeRef | string, right: MemoryRight): MemoryAccessDecision;
  /** ACL-checked write; appends to the event log with `producer.id` forced to the principal. Denied write throws. */
  write(input: ManagedMemoryGateWriteInput): MemoryEvent;
  /** ACL-checked, bounded recall — decay-ranked, or decay+semantic when a query + embedder are present. Denied read throws. */
  recall(input: ManagedMemoryGateRecallInput): Promise<MemoryPackedContext>;
  /**
   * Record ONE validated use of a recalled/cited memory event: increments its validated-use tally and
   * advances its spaced-repetition clock, so the next recall re-ranks it higher. Only the host's explicit
   * validated/cited signal calls this — bare retrieval must never reinforce (PRD 4C.4 flow 2).
   */
  recordValidatedUse(eventId: string, at?: string): void;
}

/** Options for {@link createManagedMemoryGate}. */
export interface ManagedMemoryGateOptions {
  /** The memory event log the gate reads candidates from and appends writes to. */
  readonly eventLog: MemoryEventLog;
  /**
   * The managed-memory service. When supplied, the gate delegates every grant, revoke and access check to it
   * instead of keeping its own ACL. Stored events still keep the caller's scope ref.
   */
  readonly service?: ManagedMemoryService;
  /**
   * Principal authorized by `service` to provision managed-agent scope nodes and grants.
   *
   * @default "memory-gate"
   */
  readonly adminActor?: string;
  /**
   * Default token budget for recalls that do not name one.
   *
   * @default 2048
   */
  readonly defaultTokenBudget?: number;
  /**
   * A clock returning an ISO-8601 timestamp, used for grants and as the default recall instant. Defaults to the
   * system clock.
   */
  readonly now?: () => string;
  /**
   * Identity recorded as `grantedBy` when a caller does not name one.
   *
   * @default "memory-gate"
   */
  readonly grantedBy?: string;
  /**
   * An embedder. When present, a recall with a query `q` is re-ranked by a blend of cosine relevance and decay;
   * without one, recall ranks by decay alone.
   */
  readonly embedder?: MemoryEmbedder;
  /**
   * Graph-based recall over the event log, so a question whose answer is split across two memories can be
   * answered. `true` uses the built-in extractor, which calls no model; pass your own `MemoryGraphIndex` to
   * replace it, or `false` to rank by decay (and embeddings) alone.
   *
   * It only adds to the decay score of candidates the ACL check already admitted, and the graph walk only
   * visits those candidates, so one index serves every scope without one scope's content reaching another's
   * ranking.
   *
   * @default true
   */
  readonly graph?: boolean | MemoryGraphIndex;
}

/**
 * Creates an event-log-backed memory gate using managed-service authority when supplied, otherwise local policy.
 * Initializes usage accounting and a graph index unless graph is false; its write gate disables PII redaction.
 */
export function createManagedMemoryGate(options: ManagedMemoryGateOptions): ManagedMemoryGate {
  return new ManagedMemoryGateImpl(options);
}

class ManagedMemoryGateImpl implements ManagedMemoryGate {
  private readonly eventLog: MemoryEventLog;
  private readonly writeGate = createMemoryWriteGate({ redactPii: false });
  private readonly acl: MemoryAcl = createMemoryAcl();
  private readonly tree: GateScopeTree = createGateScopeTree();
  private readonly service: ManagedMemoryService | undefined;
  private readonly adminActor: string;
  private readonly usageTally: MemoryUsageTally;
  private readonly defaultTokenBudget: number;
  private readonly now: () => string;
  private readonly grantedBy: string;
  private readonly embedder: MemoryEmbedder | undefined;
  private readonly graph: MemoryGraphIndex | undefined;

  readonly policyAuthority: "managed-service" | "gate-local";

  constructor(options: ManagedMemoryGateOptions) {
    this.eventLog = options.eventLog;
    this.service = options.service;
    this.adminActor = options.adminActor ?? "memory-gate";
    this.policyAuthority = this.service !== undefined ? "managed-service" : "gate-local";
    this.defaultTokenBudget = options.defaultTokenBudget ?? DEFAULT_RECALL_TOKEN_BUDGET;
    this.now = options.now ?? nowIso;
    this.grantedBy = options.grantedBy ?? "memory-gate";
    this.embedder = options.embedder;
    this.graph = options.graph === false
      ? undefined
      : options.graph === undefined || options.graph === true
        ? createMemoryGraphIndex()
        : options.graph;
    this.usageTally = createMemoryUsageTally({ now: () => this.now() });
  }

  ensureScope(scope: OmegaMemoryScopeRef): void {
    // Registers the node and binds it to this ref's identity fields, as a write or recall does. A ref
    // whose identity fields differ from the node's binding throws `MMS_SCOPE_MISMATCH`, so two tenants
    // that reuse one scope id cannot share its node, its grants and its events without noticing. A
    // bare id passed to `grant` or `revoke` registers the node without binding it.
    this.registerScope(scope);
  }

  grant(
    scope: OmegaMemoryScopeRef | string,
    principalId: string,
    rights: readonly MemoryRight[],
    options: { grantedBy?: string; inherited?: boolean } = {}
  ): MemoryGrant {
    const node = this.registerScopeId(scope);
    if (this.service !== undefined) {
      return this.service.grant(this.adminActor, node, principalId, rights, {
        ...(ownField(options, "inherited") !== undefined ? { inherited: ownField(options, "inherited")! } : {})
      });
    }
    return this.acl.grant({
      node,
      principalId,
      rights,
      ...(ownField(options, "inherited") !== undefined ? { inherited: ownField(options, "inherited")! } : {}),
      grantedBy: options.grantedBy ?? this.grantedBy,
      grantedAt: this.now()
    });
  }

  revoke(scope: OmegaMemoryScopeRef | string, principalId: string, rights?: readonly MemoryRight[]): void {
    // Resolve the canonical node key (so a hierarchy-path grant and its revoke target the same node).
    const node = this.registerScopeId(scope);
    if (this.service !== undefined) {
      this.service.revoke(this.adminActor, node, principalId, rights);
      return;
    }
    this.acl.revoke(node, principalId, rights);
  }

  evaluate(principalId: string, scope: OmegaMemoryScopeRef | string, right: MemoryRight): MemoryAccessDecision {
    // A ref whose identity fields differ from the ref its node is bound to names another tenant's
    // scope under a reused id: deny it before any grant is consulted.
    const mismatch = gateScopeMismatch(this, this.bindingNodeFor(scope), scope, principalId, right);
    if (mismatch !== undefined) {
      return mismatch;
    }
    if (this.service !== undefined) {
      const node = this.policyNodeFor(scope);
      try {
        return this.service.evaluateAccess(principalId, node, right);
      } catch {
        return { allowed: false, principalId, node, right, reason: "unknown managed memory scope" };
      }
    }
    return this.acl.evaluate(this.tree, principalId, scopeIdOf(scope), right);
  }

  recordValidatedUse(eventId: string, at?: string): void {
    this.usageTally.recordValidatedUse(eventId, at);
  }

  write(input: ManagedMemoryGateWriteInput): MemoryEvent {
    const node = this.registerScope(input.scope, false);
    const kind: MemoryContentEventKind = input.kind ?? "observe";
    const right: MemoryRight = kind === "consolidate" ? "consolidate" : "write";
    const decision = this.evaluate(input.principalId, input.scope, right);
    if (!decision.allowed) {
      fail("MMS_ACCESS_DENIED", `Write denied: ${decision.reason}.`, { node, principalId: input.principalId, right });
    }
    const screened = this.writeGate.screen({ scope: input.scope, content: input.content });
    // The guard rebuilds data as a plain object, which drops an own "__proto__" key before its scan; the JSON text keeps every own key.
    const dataText = input.content.data === undefined ? undefined : JSON.stringify(input.content.data);
    if (screened.blocked || (dataText !== undefined && this.writeGate.screen({ scope: input.scope, content: { text: dataText } }).blocked)) {
      fail("MMS_WRITE_BLOCKED", "Memory write blocked by credential screening.");
    }
    // Bound only once the call is allowed: a denied caller cannot claim the node for its own tenancy.
    bindGateScope(this, node, input.scope);
    // Provenance cannot be spoofed: the stored producer id is the ACL-checked principal.
    const producer: MemoryEventProducerInput = {
      ...(input.producer ?? {}),
      id: input.principalId,
      source: input.producer?.source ?? input.source ?? "runtime"
    };
    return this.eventLog.append({
      kind,
      scope: input.scope,
      producer,
      content: input.content, // the screen decides; the caller's own bytes are stored (no rebuilt copy)
      ...(input.tags !== undefined ? { tags: [...input.tags] } : {}),
      ...(input.groundTruthReceiptRef !== undefined ? { groundTruthReceiptRef: input.groundTruthReceiptRef } : {})
    });
  }

  async recall(input: ManagedMemoryGateRecallInput): Promise<MemoryPackedContext> {
    const node = this.registerScope(input.scope, false);
    const decision = this.evaluate(input.principalId, input.scope, "read");
    if (!decision.allowed) {
      fail("MMS_ACCESS_DENIED", `Read denied: ${decision.reason}.`, { node, principalId: input.principalId, right: "read" });
    }
    bindGateScope(this, node, input.scope);
    const visible = new Set<string>([input.scope.id]);
    // Scope-bounded selection: identical events in identical `seq` order to
    // `selectPackCandidates(this.eventLog.list(), visible)`, but proportional to the visible scopes
    // rather than to the whole cross-tenant corpus. Falls back to a single whole-corpus scan when the
    // log has no scope index, so a decorator that forwards only `list` still behaves exactly as before.
    const candidates = eventsVisibleThroughScopes(selectPackCandidatesFrom(this.eventLog, visible), [input.scope]);
    // Project the candidates into the association graph before recalling. Only ever the ids this
    // scope check just admitted, and `ingest` is idempotent by source id, so the projection stays
    // O(new events) per recall and can never contain something this gate refused to select.
    const graph = await this.projectGraph(candidates);
    // packContextWithRecall re-ranks by cosine relevance to `q` blended with decay when BOTH an embedder and a
    // query are present; otherwise it delegates to the pure decay pack (byte-identical to before).
    return packContextWithRecall(candidates, {
      tokenBudget: input.tokenBudget ?? this.defaultTokenBudget,
      now: input.now ?? this.now(),
      log: this.eventLog,
      // Validated-use reinforcement: only supplied when something has actually been reinforced, so an
      // un-reinforced recall stays byte-identical to the pure decay/semantic pack (empty map ≡ absent).
      ...(this.usageTally.size > 0 ? { usage: this.usageTally.snapshot() } : {}),
      ...(this.embedder !== undefined ? { embedder: this.embedder } : {}),
      ...(graph !== undefined ? { graph } : {}),
      ...(input.q !== undefined ? { query: input.q } : {}),
      // Forwarded, never defaulted here: the default lives in ONE place
      // (`memory-strategy/default-law.ts`) so the managed runtime and the store path cannot drift into
      // answering the same question under different laws.
      ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
      ...(input.staleScoreFloor !== undefined ? { staleScoreFloor: input.staleScoreFloor } : {}),
      ...(input.decay !== undefined ? { decay: input.decay } : {})
    });
  }

  /**
   * Bring the association projection up to date with the candidates THIS recall admitted.
   *
   * Fail-soft by construction: association is a ranking improvement, never a correctness dependency,
   * so an extractor that throws degrades this recall to decay/semantic rather than failing a task's
   * memory read. Returns `undefined` when association is off or nothing is projected.
   */
  private async projectGraph(candidates: readonly MemoryEvent[]): Promise<MemoryGraphIndex | undefined> {
    const graph = this.graph;
    if (graph === undefined) {
      return undefined;
    }
    const unseen = candidates.filter((event) => !graph.has(event.id));
    if (unseen.length === 0) {
      return graph;
    }
    try {
      await graph.ingest(memoryEventGraphSources(unseen));
    } catch {
      return undefined;
    }
    return graph;
  }

  /**
   * Register a scope ref and return its canonical node path (the ACL/eval key). A ref whose identity
   * fields differ from the node's binding throws `MMS_SCOPE_MISMATCH`; `bind: false` checks without
   * binding an unbound node (`write` and `recall` bind after the ACL allows them).
   */
  private registerScope(scope: OmegaMemoryScopeRef, bind = true): string {
    const settle = bind ? bindGateScope : assertGateScopeBinding;
    if (this.service !== undefined) {
      const node = this.policyNodeFor(scope);
      this.ensureServiceNode(node);
      return settle(this, node, scope);
    }
    return settle(this, this.tree.register(scope).path, scope);
  }

  /** Register a scope ref or bare id and return its canonical node path (the ACL/eval key). */
  private registerScopeId(scope: OmegaMemoryScopeRef | string): string {
    if (this.service !== undefined) {
      const node = this.policyNodeFor(scope);
      this.ensureServiceNode(node);
      return typeof scope === "string" ? node : bindGateScope(this, node, scope);
    }
    if (typeof scope === "string") {
      return this.tree.registerId(scope).path;
    }
    return this.registerScope(scope);
  }

  /**
   * Policy nodes use the original hierarchical scope path when possible. Legacy opaque runtime ids are mapped
   * deterministically into an explicit managed branch; content continues to use the original scope ref.
   */
  private policyNodeFor(scope: OmegaMemoryScopeRef | string): string {
    const id = scopeIdOf(scope);
    if (this.service === undefined) {
      return id;
    }
    try {
      this.service.tree.has(id);
      return id;
    } catch {
      return `org:runtime/team:managed/agent:${encodeURIComponent(id)}`;
    }
  }

  /** Provision the parent chain before a durable policy grant; idempotent across reloads. */
  private ensureServiceNode(path: string): void {
    const service = this.service;
    if (service === undefined) {
      return;
    }
    const segments = path.split("/");
    for (let index = 1; index <= segments.length; index += 1) {
      const current = segments.slice(0, index).join("/");
      if (!service.tree.has(current)) {
        service.addNode(this.adminActor, { path: current });
      }
    }
  }

  /** The node key a scope's binding is kept under: the same key `registerScope` returns, without registering. */
  private bindingNodeFor(scope: OmegaMemoryScopeRef | string): string {
    if (this.service !== undefined) {
      return this.policyNodeFor(scope);
    }
    const id = scopeIdOf(scope);
    return this.tree.getNode(id)?.path ?? id;
  }
}

function scopeIdOf(scope: OmegaMemoryScopeRef | string): string {
  return typeof scope === "string" ? scope : scope.id;
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
