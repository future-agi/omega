/**
 * `memory.explain` — provenance-complete recall explanation (`omega-memory-explain/v1`).
 *
 * A recall that returns text answers "what". This module answers "why", to the arithmetic:
 *
 *  1. **The admission story.** Which records were even considered, and for each one that was not,
 *     THE NAMED GATE that withheld it — from {@link memoryAdmissionVerdict}, the same law
 *     `searchMemoryRecords` filters with, so the explanation cannot drift from the behavior.
 *  2. **The ranking arithmetic.** Every scoring term as `raw x weight = points`, summed, and
 *     RECONCILED against the score the ranker actually reported. When it does not reconcile the
 *     explanation says so (`arithmeticReconciled: false`) instead of quietly presenting a plausible
 *     story — an explanation that cannot admit failure is not evidence.
 *  3. **The association hop.** For a record reached only through the graph: the seed entities, the
 *     bridging entity, and the hop count, so a two-hop recall is legible rather than magic.
 *  4. **The write chain.** Who wrote it, from what subsystem, in what session, under which gate —
 *     read from the provenance header (`memory-provenance.ts`) and from the store's own operation
 *     log, which is the audit chain, not a reconstruction.
 *
 * ## Governance: explain is an audit surface and it FAILS CLOSED
 *
 * The obvious way to build this leaks: `store.list()` returns every tenant's records, and a naive
 * "here is everything that did not match" would hand tenant A's ids to tenant B. So:
 *
 *   - itemized withheld entries are emitted ONLY for records that pass the fail-closed tenant gate
 *     ({@link memoryRecordVisibleToScopeIdentity}). A record belonging to another tenant contributes
 *     to an AGGREGATE COUNT and nothing else — not its id, not its scope, not a byte of content.
 *   - no withheld entry ever carries record content, whatever the gate.
 *
 * Explaining a recall therefore reveals strictly less than performing it.
 */

import {
  filterMemoryRecordsForScopeIdentity,
  isMemoryConnector,
  memoryAdmissionVerdict,
  memoryRecordVisibleToScopeIdentity,
  type MemoryAdmissionGate,
  type MemoryStore
} from "./stores/memory.js";
import { decideTemporalRetention, readBitemporalEnvelope, readMemoryUsage, readRetentionClass, type TemporalRetentionDecision } from "./temporal/index.js";
import { readMemoryProvenance, type MemoryWriteProvenance } from "./memory-provenance.js";
import { diagnosticCallerQuery } from "./stores/memory-tenant-gate.js";
import {
  reconstructContributions,
  readAssociation,
  round,
  type MemoryAssociationExplanation,
  type MemoryScoreContribution
} from "./memory-explain-arithmetic.js";
import type { JsonObject, MemoryQuery, MemoryRecord, MemorySearchResult } from "./types.js";

export type { MemoryAssociationExplanation, MemoryScoreContribution };

/** Protocol discriminator for recall explanation reports. */
export const OMEGA_MEMORY_EXPLAIN_PROTOCOL = "omega-memory-explain/v1" as const;

/** Float tolerance floor for reconciling the terms against the reported score; each 6-decimal leg signal adds its rounding. */
export const MEMORY_EXPLAIN_ARITHMETIC_EPSILON = 1e-6;

/** One entry of the record's write chain, read from the store's operation log. */
export interface MemoryWriteChainEntry {
  readonly operationId: string;
  readonly kind: string;
  readonly at: string;
  readonly actorAgentId?: string;
  readonly actorUserId?: string;
  /** True when the operation log redacted its content (a verifiable delete). */
  readonly redacted?: boolean;
}

/** The complete "why did this surface" answer for one ranked record. */
export interface MemorySurfacedExplanation {
  readonly rank: number;
  readonly recordId: string;
  readonly content: string;
  readonly scope: string;
  readonly score: number;
  readonly reason?: string;
  readonly contributions: readonly MemoryScoreContribution[];
  /** Sum of `contributions[].points`. */
  readonly accountedScore: number;
  /** `score - accountedScore`. Non-zero means a term the explainer could not name. */
  readonly unaccountedScore: number;
  /** Whether the terms reproduce the score within {@link MEMORY_EXPLAIN_ARITHMETIC_EPSILON} + `0.5e-6 x weight` per 6-decimal leg signal. */
  readonly arithmeticReconciled: boolean;
  readonly association?: MemoryAssociationExplanation;
  /** The provenance header, when the write was stamped. */
  readonly provenance?: MemoryWriteProvenance;
  /** True when NOTHING attests who wrote this — the honest, visible failure of an unstamped store. */
  readonly provenanceMissing: boolean;
  /** Institutional-promotion attestation (`metadata.institutional`), when this is approved knowledge. */
  readonly institutional?: JsonObject;
  /**
   * What `decideTemporalRetention` would say about this record at the query's instant. A verdict only: the usage-decay
   * law ranks recall by default, but nothing evicts or deletes on this answer; an operator acts on an `evict-candidate`.
   */
  readonly retentionVerdict?: TemporalRetentionDecision;
  readonly writeChain: readonly MemoryWriteChainEntry[];
}

/** A record that was considered and withheld. NEVER carries content. */
export interface MemoryWithheldExplanation {
  readonly recordId: string;
  readonly gate: MemoryAdmissionGate;
  readonly detail?: string;
}

/** Recall report containing admission/withholding counts, surfaced score explanations and arithmetic reconciliation status. */
export interface MemoryRecallExplanation {
  readonly protocol: typeof OMEGA_MEMORY_EXPLAIN_PROTOCOL;
  readonly explainedAt: string;
  readonly query: MemoryQuery;
  /** Records the query's tenant could see at explain time (the whole store with `includeCrossTenantCounts`). */
  readonly storeRecordCount: number;
  /** Records that passed admission and were scored. */
  readonly admittedCount: number;
  /** Withheld count per gate, over the tenant's records (every record with `includeCrossTenantCounts`). */
  readonly withheldByGate: Readonly<Record<string, number>>;
  /** Itemized withheld records — only those this query's tenant may see at all. */
  readonly withheld: readonly MemoryWithheldExplanation[];
  /** Other tenants' records, counted only with `includeCrossTenantCounts`; never itemized. */
  readonly withheldCrossTenantCount?: number;
  readonly surfaced: readonly MemorySurfacedExplanation[];
  /** True when EVERY surfaced record's arithmetic reconciled. The explanation's own honesty flag. */
  readonly arithmeticReconciled: boolean;
  /** Surfaced records for which nothing attests the writer. */
  readonly unattributedCount: number;
}

/** Options for {@link explainMemoryRecall} and a store's `explain(query, options)`. */
export interface ExplainMemoryRecallOptions {
  /**
   * Injected clock for deterministic tests, returning the ISO-8601 `explainedAt` timestamp. Defaults
   * to `new Date().toISOString()`.
   */
  readonly now?: () => string;
  /**
   * Pre-computed results, when the caller already ran the search and wants it explained verbatim.
   * When omitted, the query is run again on the store with `includeDiagnostics` forced on. Results
   * produced without diagnostics carry no signals, so their arithmetic may not reconcile.
   */
  readonly results?: readonly MemorySearchResult[];
  /**
   * Full record set, used to count and itemize the records the query withheld. Defaults to
   * `store.list()`.
   */
  readonly records?: readonly MemoryRecord[];
  /**
   * Cap on itemized withheld entries. Default 200. Aggregate counts are never capped.
   *
   * @default 200
   */
  readonly maxWithheld?: number;
  /**
   * Operator view: count every record in the store, other tenants' included, in `storeRecordCount` and
   * `withheldByGate`, and report `withheldCrossTenantCount`. Off by default, because those numbers tell
   * a tenant how much other tenants store. Other tenants' records are never itemized either way.
   *
   * @default false
   */
  readonly includeCrossTenantCounts?: boolean;
}

/** A store that can explain its own recall. */
export type ExplainableMemoryStore<S extends MemoryStore> = S & {
  explain(query: MemoryQuery, options?: ExplainMemoryRecallOptions): Promise<MemoryRecallExplanation>;
};

/**
 * Wrap a store so it answers `explain(query)` alongside `search(query)`.
 *
 * A `Proxy` that adds one method and forwards everything else verbatim, so the full connector
 * surface and `isMemoryConnector` detection survive — the same discipline
 * `createProvenanceStampingMemoryStore` uses.
 */
export function createExplainableMemoryStore<S extends MemoryStore>(inner: S): ExplainableMemoryStore<S> {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "explain") {
        return (query: MemoryQuery, options?: ExplainMemoryRecallOptions) =>
          explainMemoryRecall(target, query, options);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" && !isFixedMember(target, prop) ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  }) as ExplainableMemoryStore<S>;
}

/**
 * Explain one recall.
 *
 * Runs the SAME query the caller would run (diagnostics forced on so the ranker emits its signals),
 * then reconstructs the arithmetic from those signals and joins provenance and the operation log.
 */
export async function explainMemoryRecall(
  store: MemoryStore,
  query: MemoryQuery,
  options: ExplainMemoryRecallOptions = {}
): Promise<MemoryRecallExplanation> {
  const now = options.now ?? (() => new Date().toISOString());
  const diagnosticQuery = diagnosticCallerQuery(query, diagnosticRetrieval);
  const results = options.results ?? (await store.search(diagnosticQuery));
  const allRecords = options.records ?? (await store.list());

  const withheldByGate: Record<string, number> = {};
  const withheld: MemoryWithheldExplanation[] = [];
  const maxWithheld = options.maxWithheld ?? 200;
  let admittedCount = 0;
  let crossTenantWithheld = 0;
  const identity = scopeIdentityOf(query);

  const operatorCounts = options.includeCrossTenantCounts === true;
  let visibleCount = 0;
  for (const record of allRecords) {
    const visible = memoryRecordVisibleToScopeIdentity(record, identity);
    if (visible) visibleCount += 1;
    const verdict = memoryAdmissionVerdict(record, query);
    if (verdict.admitted) {
      admittedCount += 1;
      continue;
    }
    // FAIL-CLOSED: a record this query's tenant could never read is not even a count, unless an
    // operator asked for whole-store counts; it is never itemized.
    if (!visible) {
      crossTenantWithheld += 1;
      if (!operatorCounts) continue;
    }
    const gate = verdict.gate ?? "tenant_identity";
    withheldByGate[gate] = (withheldByGate[gate] ?? 0) + 1;
    if (!visible) continue;
    if (withheld.length < maxWithheld) {
      withheld.push({ recordId: record.id, gate, ...(verdict.detail !== undefined ? { detail: verdict.detail } : {}) });
    }
  }

  const operations = await loadOperations(store, results);
  const verdictAt = typeof query.now === "string" ? query.now : now();
  const surfaced = results.map((result, index) => explainOne(result, index + 1, operations, verdictAt));

  return {
    protocol: OMEGA_MEMORY_EXPLAIN_PROTOCOL,
    explainedAt: now(),
    query,
    storeRecordCount: operatorCounts ? allRecords.length : visibleCount,
    admittedCount,
    withheldByGate,
    withheld,
    ...(operatorCounts ? { withheldCrossTenantCount: crossTenantWithheld } : {}),
    surfaced,
    arithmeticReconciled: surfaced.every((item) => item.arithmeticReconciled),
    unattributedCount: surfaced.filter((item) => item.provenanceMissing).length
  };
}

/** Recall identity as a {@link filterMemoryRecordsForScopeIdentity} identity. */
function scopeIdentityOf(query: MemoryQuery): Parameters<typeof filterMemoryRecordsForScopeIdentity>[1] {
  return {
    ...(ownField(query, "ownerId") !== undefined ? { ownerId: ownField(query, "ownerId")! } : {}), // the query's own ids (P-POLL B2)
    ...(ownField(query, "orgId") !== undefined ? { orgId: ownField(query, "orgId")! } : {}),
    ...(ownField(query, "workspaceId") !== undefined ? { workspaceId: ownField(query, "workspaceId")! } : {}),
    ...(ownField(query, "agentId") !== undefined ? { agentId: ownField(query, "agentId")! } : {}),
    ...(ownField(query, "sessionId") !== undefined ? { sessionId: ownField(query, "sessionId")! } : {})
  };
}

/** Read the operation log for the surfaced records, when the store keeps one. */
async function loadOperations(
  store: MemoryStore,
  results: readonly MemorySearchResult[]
): Promise<Map<string, MemoryWriteChainEntry[]>> {
  const byRecord = new Map<string, MemoryWriteChainEntry[]>();
  if (!isMemoryConnector(store) || results.length === 0) {
    return byRecord;
  }
  for (const result of results) {
    const operations = await store.listOperations({ memoryId: result.record.id });
    byRecord.set(
      result.record.id,
      operations.map((operation) => ({
        operationId: operation.id,
        kind: operation.kind,
        at: operation.createdAt,
        ...(operation.actorAgentId !== undefined ? { actorAgentId: operation.actorAgentId } : {}),
        ...(operation.actorUserId !== undefined ? { actorUserId: operation.actorUserId } : {}),
        ...(operation.metadata?.redacted === true ? { redacted: true } : {})
      }))
    );
  }
  return byRecord;
}

function retentionVerdictOf(record: MemoryRecord, at: string): TemporalRetentionDecision | undefined {
  try {
    const envelope = readBitemporalEnvelope(record.metadata);
    const usage = readMemoryUsage(record.metadata);
    return decideTemporalRetention({
      retentionClass: readRetentionClass(record.metadata),
      anchoredAt: envelope?.recordedAt ?? record.createdAt,
      ...(usage !== undefined ? { usage } : {}),
      now: at,
      contested: envelope?.openDecisionId !== undefined,
      superseded: envelope?.supersededBy !== undefined
    });
  } catch {
    return undefined; // A malformed envelope or instant yields no verdict, never a failed explanation.
  }
}

function explainOne(
  result: MemorySearchResult,
  rank: number,
  operations: Map<string, MemoryWriteChainEntry[]>,
  verdictAt: string
): MemorySurfacedExplanation {
  const signals = result.signals ?? {};
  const contributions = reconstructContributions(signals);
  const demotion = diagnosticData(signals, "supersessionDemotion");
  const originalScore = diagnosticData(demotion, "originalScore");
  const factor = diagnosticData(demotion, "factor");
  if (typeof originalScore === "number" && Number.isFinite(originalScore)
    && typeof factor === "number" && Number.isFinite(factor)) {
    contributions.push({ signal: "supersessionDemotion", raw: originalScore,
      weight: factor - 1, points: round(originalScore * (factor - 1)),
      explanation: "newer candidate states a different value for the same subject and slot" });
  }
  const accounted = contributions.reduce((sum, item) => sum + item.points, 0);
  const unaccounted = round(result.score - accounted);
  const provenance = readMemoryProvenance(result.record);
  const association = readAssociation(signals);
  const institutional = readInstitutional(result.record);
  const retentionVerdict = retentionVerdictOf(result.record, verdictAt);
  return {
    rank,
    recordId: result.record.id,
    content: result.record.content,
    scope: result.record.scope,
    score: result.score,
    ...(result.reason !== undefined ? { reason: result.reason } : {}),
    contributions,
    accountedScore: round(accounted),
    unaccountedScore: unaccounted,
    arithmeticReconciled: Math.abs(unaccounted) <= reconciliationTolerance(contributions),
    ...(association !== undefined ? { association } : {}),
    ...(provenance !== undefined ? { provenance } : {}),
    provenanceMissing: provenance === undefined,
    ...(institutional !== undefined ? { institutional } : {}),
    ...(retentionVerdict !== undefined ? { retentionVerdict } : {}),
    writeChain: operations.get(result.record.id) ?? []
  };
}

/** Half a unit in the 6th decimal: the rounding every `Number(x.toFixed(6))` leg signal carries. */
const PUBLISHED_SIGNAL_HALF_UNIT = 0.5e-6;

/** Terms `reconstructContributions` rebuilds from a leg signal the ranker publishes rounded to 6 decimals. */
const ROUNDED_SIGNAL_TERMS: ReadonlySet<string> = new Set(["embedding", "graph", "bm25", "readmissionDecay"]);

/**
 * The tolerance one row reconciles within.
 *
 * {@link MEMORY_EXPLAIN_ARITHMETIC_EPSILON} is only the floor. The ranker adds each weighted leg at full
 * precision but publishes the leg's raw signal rounded to 6 decimals, so a term rebuilt as
 * `rounded raw x weight` is exact only to half a unit in that decimal times the weight: up to 2e-6 for
 * BM25's weight of 4 and 6e-5 for the embedding leg's 120. A flat 1e-6 reported that rounding as a term
 * nobody could name. A term the explainer really cannot name is still caught unless it is smaller than
 * this bound.
 */
function reconciliationTolerance(contributions: readonly MemoryScoreContribution[]): number {
  return contributions.reduce(
    (tolerance, item) =>
      ROUNDED_SIGNAL_TERMS.has(item.signal) ? tolerance + PUBLISHED_SIGNAL_HALF_UNIT * Math.abs(item.weight) : tolerance,
    MEMORY_EXPLAIN_ARITHMETIC_EPSILON
  );
}

function readInstitutional(record: MemoryRecord): JsonObject | undefined {
  const value = record.metadata?.institutional;
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

/** Render an explanation as the block a person (or a model) reads. Stable, greppable, no colour. */
export function formatMemoryRecallExplanation(explanation: MemoryRecallExplanation): string {
  const lines: string[] = [
    `memory.explain ${explanation.protocol}`,
    `query: ${JSON.stringify(explanation.query.text)} scopes=[${explanation.query.scopes.join(",")}]`,
    `store=${explanation.storeRecordCount} admitted=${explanation.admittedCount} surfaced=${explanation.surfaced.length}`,
    `arithmeticReconciled=${explanation.arithmeticReconciled} unattributed=${explanation.unattributedCount}`
  ];
  for (const item of explanation.surfaced) {
    lines.push(`#${item.rank} ${item.recordId} score=${round(item.score)} :: ${item.content}`);
    for (const contribution of item.contributions) {
      lines.push(`    ${contribution.signal}: ${contribution.raw} x ${contribution.weight} = ${contribution.points}  (${contribution.explanation})`);
    }
    lines.push(`    = ${item.accountedScore} accounted, ${item.unaccountedScore} unaccounted, reconciled=${item.arithmeticReconciled}`);
    if (item.association !== undefined) {
      lines.push(
        `    association: reached ${item.association.hops} hop(s) via "${item.association.viaEntity}" from seeds [${item.association.seedEntities.join(", ")}]`
      );
    }
    lines.push(
      ownField(item, "provenance") === undefined
        ? "    provenance: NONE — nothing attests who wrote this record"
        : `    provenance: source=${ownField(item, "provenance")!.source} writer=${ownField(item, "provenance")!.writerAgentId ?? "(unknown)"} session=${ownField(ownField(item, "provenance")!, "sessionId") ?? "(unknown)"} at=${ownField(item, "provenance")!.writtenAt}`
    );
    if (item.institutional !== undefined) {
      lines.push(`    institutional: ${JSON.stringify(item.institutional)}`);
    }
    for (const entry of item.writeChain) {
      lines.push(`    chain: ${entry.kind} at ${entry.at} by ${entry.actorUserId ?? entry.actorAgentId ?? "(unattributed)"}${entry.redacted === true ? " [redacted]" : ""}`);
    }
  }
  const gates = Object.entries(explanation.withheldByGate).map(([gate, count]) => `${gate}=${count}`);
  const crossTenant =
    explanation.withheldCrossTenantCount !== undefined ? ` crossTenantSuppressed=${explanation.withheldCrossTenantCount}` : "";
  lines.push(`withheld: ${gates.length > 0 ? gates.join(" ") : "(none)"}${crossTenant}`);
  return lines.join("\n");
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { ownField } from "./internal/own-fields.js"; import { isFixedMember } from "./internal/fixed-member.js";

const EXPLAIN_OPT_IN_KEYS: ReadonlySet<string> = new Set(["answerFromRecalledEvidence", "replyQueryGate", "gistBlend", "supersessionDemotion", "supersessionOrder", "predicatePairRecall", "preferenceIntent", "turnNeighbours", "recencyFromValidTime", "queryCenteredWindow", "selectionNoPad", "budgetFirstRecall", "conversationFactValidity", "factSourceFusion", "factAugmentedKey", "sessionSummaries", "sessionDiversity", "ingestSeqTieBreak", "ingestSeqRecency"]);

/** Precomputed diagnostics are untrusted: only own data, never inherited fields or getters. */
function diagnosticData(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

/**
 * The caller's retrieval policy plus includeDiagnostics, so the explanation runs the same recall: other keys are
 * copied as a spread copies them; opt-in switches only from an own DATA property (kept even when non-enumerable),
 * so an accessor is never invoked and never becomes an enabling own value.
 */
function diagnosticRetrieval(retrieval: MemoryQuery["retrieval"]): NonNullable<MemoryQuery["retrieval"]> {
  const copy = Object.create(diagnosticPrototype(retrieval)) as Record<PropertyKey, unknown>;
  const put = (key: PropertyKey, value: unknown): void => {
    Object.defineProperty(copy, key, { value, enumerable: true, writable: true, configurable: true });
  };
  if (retrieval !== undefined && retrieval !== null) {
    for (const key of Reflect.ownKeys(retrieval)) {
      const descriptor = Object.getOwnPropertyDescriptor(retrieval, key);
      if (descriptor === undefined) continue;
      if (typeof key === "string" && EXPLAIN_OPT_IN_KEYS.has(key)) {
        if (Object.hasOwn(descriptor, "value") && (key !== "predicatePairRecall" || descriptor.value === true)) put(key, descriptor.value);
        continue;
      }
      if (descriptor.enumerable === true) put(key, (retrieval as unknown as Record<PropertyKey, unknown>)[key]);
    }
  }
  put("includeDiagnostics", true);
  return copy as unknown as NonNullable<MemoryQuery["retrieval"]>;
}

/**
 * Search reads conversationFactValidity by own descriptor: an own accessor, or a key present only by inheritance,
 * means no preference, even when answerFromRecalledEvidence would default it to "auto". The copy keeps own data
 * only, so in those two cases it inherits an undefined placeholder instead: present but not own, read by search
 * the same way, and the caller's accessor or inherited value is never read.
 */
function diagnosticPrototype(retrieval: MemoryQuery["retrieval"]): object {
  if (retrieval === undefined || retrieval === null || typeof retrieval !== "object") return Object.prototype;
  const own = Object.getOwnPropertyDescriptor(retrieval, "conversationFactValidity");
  const presentWithoutOwnData = own !== undefined ? !Object.hasOwn(own, "value") : "conversationFactValidity" in retrieval;
  // An inherited `mode` may be "exact" (mayBeExactMode): an inherited placeholder keeps that abstention unread.
  const inheritedMode = !Object.hasOwn(retrieval, "mode") && "mode" in retrieval;
  if (!presentWithoutOwnData && !inheritedMode) return Object.prototype;
  const placeholder = { value: undefined, enumerable: false, writable: true, configurable: true };
  return Object.create(Object.prototype, {
    ...(presentWithoutOwnData ? { conversationFactValidity: placeholder } : {}),
    ...(inheritedMode ? { mode: placeholder } : {})
  }) as object;
}
