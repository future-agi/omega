/**
 * 4D.1 consolidation / rest cycles: the Nidra mechanism over the memory event log.
 *
 * A rest cycle scans one scope's live content events, groups repeat observations by content
 * fingerprint, and for each repeated group appends ONE derived candidate summary that cites every
 * input it consolidates (`metadata.consolidatedFrom`). Same-subject events whose content DISAGREES
 * are reported as contradiction clusters (shared `conflicts_with` vocabulary with the guards lane)
 * and are excluded from candidate emission - conflicts resolve first, they are never averaged away.
 *
 * ## The law: consolidation must NOT create durable truth without promotion
 *
 * Candidate summaries are appended through the log's ordinary write path and therefore START at
 * tier `unverified`. Durability still requires a later `promote` event carrying a sanctioned
 * `PromotionDecision` - a rest cycle organizes and proposes, it never certifies. This is the
 * anti-laundering rule: a derived summary must never smuggle low-trust content into apparent
 * authority (PM-PRD 4D.1).
 *
 * ## Idempotency per cycle window
 *
 * Re-running over an already-consolidated window is a no-op: the cycle consults the
 * `consolidatedFrom` lineage of every LIVE prior summary and skips any group whose members are all
 * already cited. A late-arriving repeat re-opens its group, producing one new canonical candidate
 * citing the FULL group (originals persist untouched - no destructive merge, so a bad merge can be
 * unwound by deleting the summary, which also re-opens the group for the next cycle).
 *
 * WHY inputs are filtered: deleted events are gone from every view; redacted content must never be
 * resurfaced through a summary; and derived summaries (anything carrying `consolidatedFrom`) plus
 * explicit `consolidate`-kind events are outputs, not inputs - consolidating summaries of summaries
 * would compound unverified content into apparent weight.
 *
 * ## Semantic grouping (opt-in, deterministic)
 *
 * By default groups are BYTE-identical content fingerprints, so a paraphrase never merges. When
 * precomputed per-event embeddings are supplied (`eventEmbeddings`, or via the async
 * {@link runSemanticConsolidationCycle} which embeds through an injected {@link MemoryEmbedder}),
 * byte-identical fingerprint groups whose representatives have cosine similarity at/above a
 * threshold are merged into ONE cluster, so near-duplicate observations consolidate together. The
 * clusterer is a deterministic greedy pass over fingerprint groups in first-seen (`seq`) order;
 * with no embeddings it is byte-for-byte the original grouping. Merging never crosses a
 * contradiction: contested (same-subject, disagreeing) events are excluded exactly as before.
 */

import { createId, nowIso } from "../internal/id.js";
import { cosineSimilarity, type MemoryEmbedder } from "../embedding.js";
import type { MemoryEvent, MemoryEventKind, MemoryEventLog } from "../event-log/index.js";
import {
  CONFLICTS_WITH_RELATION,
  CONSOLIDATED_FROM_KEY,
  CONSOLIDATION_CYCLE_KEY,
  canonicalSha256,
  failMgmt,
  sameMemoryScopeAuthority,
  type ConsolidationCandidate,
  type ConsolidationCycleOptions,
  type ConsolidationCycleReport,
  type ContradictionCluster
} from "./types.js";

/** Content kinds a cycle may examine; `consolidate` is a derived-output kind, never an input. */
const CONSOLIDATABLE_KINDS: readonly MemoryEventKind[] = ["observe", "claim", "lesson"];
const ALL_CONTENT_KINDS: readonly MemoryEventKind[] = ["observe", "claim", "lesson", "consolidate"];

/** Stable producer identity for events this cycle appends. */
const CONSOLIDATION_PRODUCER = { id: "memory-mgmt/consolidation", source: "consolidation" as const };

/**
 * Default cosine-similarity threshold at/above which two byte-distinct content fingerprints merge
 * into one semantic cluster. High by design: consolidation must merge only near-duplicates, never
 * merely related observations (that would launder distinct content into one candidate).
 */
export const DEFAULT_CONSOLIDATION_SIMILARITY = 0.86;

/** How a group joins a cluster: against the cluster's first group (`"single"`, the default) or against every member group (`"complete"`). */
export type ConsolidationLinkage = "single" | "complete";
/** Whose content a summary carries: the first member's (`"first"`, the default) or the medoid's (`"medoid"`). */
export type ConsolidationSummaryContent = "first" | "medoid";

/**
 * Options for the deterministic, synchronous `runConsolidationCycle`: the cycle options plus optional
 * embeddings for merging near-duplicate groups. Without the embeddings, only identical events are grouped.
 */
export interface DeterministicConsolidationOptions extends ConsolidationCycleOptions {
  /**
   * Precomputed embeddings keyed by event id. When present, groups of identical events whose representative
   * vectors are cosine-similar are merged into one cluster. When absent, only identical events are grouped.
   */
  readonly eventEmbeddings?: ReadonlyMap<string, number[]>;
  /**
   * Cosine similarity at or above which two groups merge.
   *
   * @default 0.86
   */
  readonly similarityThreshold?: number;
  /** How a group joins a cluster. `"single"` (default) is the legacy name of the greedy leader (star-linkage) rule: a group joins the first cluster whose first group clears the threshold, so members can sit up to twice the angle apart; `"complete"` needs the threshold between the events of two key groups, and never merges a group whose own events are below it (a group's own events are as the key put them). Read as own data only. */
  readonly linkage?: ConsolidationLinkage;
  /** Whose content the summary carries. `"first"` (default) is the earliest member; `"medoid"` the member with the highest mean cosine to the others. Every member is still cited. Read as own data only. */
  readonly summaryContent?: ConsolidationSummaryContent;
}

/**
 * Options for the async `runSemanticConsolidationCycle`: the cycle options plus an optional embedder. Without
 * an embedder, only identical events are grouped.
 */
export interface SemanticConsolidationOptions extends ConsolidationCycleOptions {
  /**
   * A text embedder. The cycle embeds each candidate once and merges similar groups; without one, only
   * identical events are grouped.
   */
  readonly embedder?: MemoryEmbedder;
  /**
   * Cosine similarity at or above which two groups merge.
   *
   * @default 0.86
   */
  readonly similarityThreshold?: number;
  /** As {@link DeterministicConsolidationOptions.linkage}. */
  readonly linkage?: ConsolidationLinkage;
  /** As {@link DeterministicConsolidationOptions.summaryContent}. */
  readonly summaryContent?: ConsolidationSummaryContent;
}

/** One candidate cluster: a representative fingerprint plus its member events (in `seq` order). */
interface CandidateCluster {
  readonly fingerprint: string;
  readonly members: MemoryEvent[];
}

/**
 * Run one consolidation rest cycle over `options.scope` (matched by exact `scope.id`). Appends at
 * most one UNVERIFIED candidate summary per repeated content group and returns a receipt-shaped
 * {@link ConsolidationCycleReport}. Groups are byte-identical fingerprints unless
 * `options.eventEmbeddings` enables semantic clustering (see the module header). See it also for
 * the promotion law, idempotency rule, and input filters.
 */
export function runConsolidationCycle(log: MemoryEventLog, options: DeterministicConsolidationOptions): ConsolidationCycleReport {
  const scopeId = ownField(options, "scope")?.id?.trim(); // a cycle without a scope of its own is refused (P-POLL PP-33)
  if (scopeId === undefined || scopeId.length === 0) {
    failMgmt("MMG_INVALID_SCOPE", "runConsolidationCycle requires a scope with a non-empty id.");
  }
  const now = options.now ?? nowIso;
  const contentKeyOf = options.contentKeyOf ?? defaultContentKey;
  const subjectKeyOf = options.subjectKeyOf ?? defaultSubjectKey;
  const startedAt = now();
  const cycleId = createId("mcyc");

  const events = [...log.list()].sort((a, b) => a.seq - b.seq);

  // Lineage of every LIVE prior summary: which input ids are already consolidated. A deleted
  // summary drops out here on purpose - unwinding a bad merge re-opens its group.
  const alreadyConsolidated = new Set<string>();
  for (const event of events) {
    if (log.isDeleted(event.id)) {
      continue;
    }
    const lineage = event.metadata?.[CONSOLIDATED_FROM_KEY];
    if (Array.isArray(lineage)) {
      for (const id of lineage) {
        if (typeof id === "string") {
          alreadyConsolidated.add(id);
        }
      }
    }
  }

  let scanned = 0;
  const groups = new Map<string, MemoryEvent[]>();
  for (const event of events) {
    if (!ALL_CONTENT_KINDS.includes(event.kind) || !sameMemoryScopeAuthority(event.scope, options.scope) || log.isDeleted(event.id)) {
      continue;
    }
    scanned += 1;
    if (!CONSOLIDATABLE_KINDS.includes(event.kind) || log.isRedacted(event.id)) {
      continue;
    }
    if (event.metadata?.[CONSOLIDATED_FROM_KEY] !== undefined || event.content === undefined) {
      continue;
    }
    const fingerprint = contentKeyOf(event);
    const group = groups.get(fingerprint);
    if (group === undefined) {
      groups.set(fingerprint, [event]);
    } else {
      group.push(event);
    }
  }

  const contradictionClusters = detectContradictions(groups, contentKeyOf, subjectKeyOf);
  const contested = new Set<string>(contradictionClusters.flatMap((cluster) => cluster.eventIds));

  const threshold = options.similarityThreshold ?? DEFAULT_CONSOLIDATION_SIMILARITY;
  const linkage = ownDataOption(options, "linkage") === "complete" ? "complete" : "single";
  const clusters = buildClusters(groups, options.eventEmbeddings, threshold, linkage);
  const medoid = ownDataOption(options, "summaryContent") === "medoid";

  const consolidatedCandidates: ConsolidationCandidate[] = [];
  for (const { fingerprint, members } of clusters) {
    if (members.length < 2 || members.some((event) => contested.has(event.id))) {
      continue;
    }
    const ids = members.map((event) => event.id);
    if (ids.every((id) => alreadyConsolidated.has(id))) {
      continue; // Idempotent: this window is already consolidated.
    }
    const first = medoid ? medoidOf(members, options.eventEmbeddings) : members[0];
    const content = first?.content;
    if (first === undefined || content === undefined) {
      continue;
    }
    const summary = log.append({
      kind: "observe",
      scope: options.scope,
      producer: CONSOLIDATION_PRODUCER,
      recordedAt: now(),
      content,
      tags: ["consolidated"],
      metadata: { [CONSOLIDATED_FROM_KEY]: ids, [CONSOLIDATION_CYCLE_KEY]: cycleId, occurrences: ids.length }
    });
    consolidatedCandidates.push({ eventId: summary.id, fingerprint, consolidatedFrom: ids });
  }

  return {
    cycleId,
    scopeId,
    scanned,
    consolidatedCandidates,
    contradictionClusters,
    startedAt,
    finishedAt: now()
  };
}

/**
 * Async convenience over {@link runConsolidationCycle}: when `options.embedder` is present, embed
 * every candidate event once and run the cycle with semantic clustering; when it is absent, this is
 * an exact byte-identical passthrough to the synchronous core (no embeddings, no merge).
 */
export async function runSemanticConsolidationCycle(
  log: MemoryEventLog,
  options: SemanticConsolidationOptions
): Promise<ConsolidationCycleReport> {
  const embedder = options.embedder;
  if (embedder === undefined) {
    return runConsolidationCycle(log, options);
  }
  const scopeId = ownField(options, "scope")?.id?.trim(); // a cycle without a scope of its own is refused (P-POLL PP-33)
  if (scopeId === undefined || scopeId.length === 0) {
    failMgmt("MMG_INVALID_SCOPE", "runSemanticConsolidationCycle requires a scope with a non-empty id.");
  }
  const eventEmbeddings = new Map<string, number[]>();
  for (const event of log.list()) {
    if (!isGroupingCandidate(log, event, options.scope)) {
      continue;
    }
    const vector = await embedder.embed(consolidationEmbeddingText(event));
    if (Array.isArray(vector) && vector.length > 0) {
      eventEmbeddings.set(event.id, vector);
    }
  }
  // Hand the options on as a spread did (same traps, an accessor scope/now/threshold honoured), except linkage and summaryContent: the cycle reads those as own data, so no getter of theirs runs.
  const own: Record<PropertyKey, unknown> = {};
  for (const key of Reflect.ownKeys(options)) {
    const descriptor = Object.getOwnPropertyDescriptor(options, key);
    if (descriptor?.enumerable !== true) continue;
    own[key] = key === "linkage" || key === "summaryContent" ? descriptor.value : (options as unknown as Record<PropertyKey, unknown>)[key];
  }
  return runConsolidationCycle(log, { ...own, eventEmbeddings } as unknown as DeterministicConsolidationOptions);
}

/**
 * Deterministic greedy clustering over fingerprint groups (first-seen `seq` order). Without
 * `embeddings` every group is its own cluster - byte-for-byte the original grouping. With
 * embeddings, a group merges into the FIRST existing cluster whose representative vector is
 * cosine-similar at/above `threshold`; a group whose representative has no usable embedding always
 * stands alone (cosine of an empty vector is 0). Members are returned in `seq` order.
 */
function buildClusters(
  groups: ReadonlyMap<string, readonly MemoryEvent[]>,
  embeddings: ReadonlyMap<string, number[]> | undefined,
  threshold: number,
  linkage: ConsolidationLinkage = "single"
): readonly CandidateCluster[] {
  const base = [...groups.entries()].map(([fingerprint, members]) => ({ fingerprint, members: [...members] }));
  if (embeddings === undefined) {
    return base;
  }
  const clusters: Array<{ fingerprint: string; members: MemoryEvent[]; rep: readonly number[]; reps: Array<readonly number[]>; open: boolean }> = [];
  const vectorOf = (event: MemoryEvent): readonly number[] => embeddings.get(event.id) ?? [];
  // Under complete linkage a group whose own events are not all pairwise at/above the threshold (the key put them together) stays a cluster of its own.
  const coherent = (members: readonly MemoryEvent[]): boolean =>
    linkage !== "complete" || members.every((event, index) => members.every((other, at) => at <= index || (vectorOf(event).length > 0 && vectorOf(other).length > 0 && cosineSimilarity(vectorOf(event), vectorOf(other)) >= threshold)));
  for (const group of base) {
    const rep = embeddings.get(group.members[0]?.id ?? "") ?? [];
    const open = coherent(group.members);
    let joined = false;
    if (rep.length > 0 && open) {
      for (const cluster of clusters) {
        if (!cluster.open) continue;
        // Complete linkage holds between member events (a custom key can put different texts in one group), not only between representatives.
        const near = linkage === "complete"
          ? group.members.every((event) => vectorOf(event).length > 0 && cluster.members.every((other) => vectorOf(other).length > 0 && cosineSimilarity(vectorOf(event), vectorOf(other)) >= threshold))
          : cluster.rep.length > 0 && cosineSimilarity(rep, cluster.rep) >= threshold;
        if (near) {
          cluster.members.push(...group.members);
          cluster.reps.push(rep);
          joined = true;
          break;
        }
      }
    }
    if (!joined) {
      clusters.push({ fingerprint: group.fingerprint, members: [...group.members], rep, reps: [rep], open });
    }
  }
  return clusters.map((cluster) => ({
    fingerprint: cluster.fingerprint,
    members: [...cluster.members].sort((a, b) => a.seq - b.seq)
  }));
}

/**
 * True iff `event` is a grouping input for `scopeId`: a consolidatable content kind, in scope, not
 * deleted/redacted, not a derived summary, carrying content. Mirrors the grouping filter in
 * {@link runConsolidationCycle} so the embedder embeds exactly the events that can cluster.
 */
function isGroupingCandidate(log: MemoryEventLog, event: MemoryEvent, scope: MemoryEvent["scope"]): boolean {
  return (
    CONSOLIDATABLE_KINDS.includes(event.kind) &&
    sameMemoryScopeAuthority(event.scope, scope) &&
    !log.isDeleted(event.id) &&
    !log.isRedacted(event.id) &&
    event.metadata?.[CONSOLIDATED_FROM_KEY] === undefined &&
    event.content !== undefined
  );
}

/** Embedding text for a candidate: its natural-language `text`, else canonical JSON of its `data`. */
function consolidationEmbeddingText(event: MemoryEvent): string {
  const text = event.content?.text;
  if (typeof text === "string" && text.trim().length > 0) {
    return text;
  }
  const data = event.content?.data;
  return data !== undefined ? JSON.stringify(data) : "";
}

/** Default fingerprint: canonical SHA-256 of the event's content, so byte-equal content groups. */
function defaultContentKey(event: MemoryEvent): string {
  return canonicalSha256({ text: event.content?.text, data: event.content?.data });
}

/** Default subject key: `content.data.subject` when it is a non-empty string. */
function defaultSubjectKey(event: MemoryEvent): string | undefined {
  const subject = event.content?.data?.["subject"];
  return typeof subject === "string" && subject.trim().length > 0 ? subject : undefined;
}

/**
 * Same subject + more than one distinct content fingerprint = a contradiction cluster. Clusters
 * are REPORT entries (returned in the receipt), not log writes: resolving a conflict is a governed
 * act for the guards/promotion machinery, not something a rest cycle decides on its own.
 */
function detectContradictions(
  groups: ReadonlyMap<string, readonly MemoryEvent[]>,
  contentKeyOf: (event: MemoryEvent) => string,
  subjectKeyOf: (event: MemoryEvent) => string | undefined
): readonly ContradictionCluster[] {
  const bySubject = new Map<string, MemoryEvent[]>();
  for (const group of groups.values()) {
    for (const event of group) {
      const subject = subjectKeyOf(event);
      if (subject === undefined) {
        continue;
      }
      const members = bySubject.get(subject);
      if (members === undefined) {
        bySubject.set(subject, [event]);
      } else {
        members.push(event);
      }
    }
  }

  const clusters: ContradictionCluster[] = [];
  for (const [subjectKey, members] of bySubject) {
    const fingerprints: string[] = [];
    for (const event of members) {
      const fingerprint = contentKeyOf(event);
      if (!fingerprints.includes(fingerprint)) {
        fingerprints.push(fingerprint);
      }
    }
    if (fingerprints.length < 2) {
      continue;
    }
    clusters.push({
      subjectKey,
      relation: CONFLICTS_WITH_RELATION,
      eventIds: [...members].sort((a, b) => a.seq - b.seq).map((event) => event.id),
      fingerprints
    });
  }
  return clusters;
}

/** An option's own data value: an inherited value or an accessor reads as absent, and no getter is invoked. */
function ownDataOption(options: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(options, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

/** The member with the highest mean cosine to the other members (a member without an embedding counts 0); ties go to the earliest. */
function medoidOf(members: readonly MemoryEvent[], embeddings: ReadonlyMap<string, number[]> | undefined): MemoryEvent | undefined {
  const vectors = members.map((event) => embeddings?.get(event.id) ?? []);
  let best = 0;
  let bestMean = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < members.length; index += 1) {
    let sum = 0;
    for (let other = 0; other < members.length; other += 1) {
      if (other !== index) sum += cosineSimilarity(vectors[index]!, vectors[other]!);
    }
    const mean = members.length > 1 ? sum / (members.length - 1) : 0;
    if (mean > bestMean + 1e-12) { bestMean = mean; best = index; } // exact ties go to the earliest despite float noise
  }
  return members[best];
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
