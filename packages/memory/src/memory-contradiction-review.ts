/**
 * Contradiction, surfaced to a person (`omega-memory-contradiction-review/v1`).
 *
 * `guards/contradiction.ts:22-27` states its own hard limit verbatim: it "cannot
 * distinguish temporal succession ('the limit CHANGED to 500') from same-time contradiction — both
 * are reported and the resolution workflow adjudicates." That resolution workflow is this module,
 * and its honest answer is: **a machine cannot know which one it is, so ask the person who does.**
 *
 * The industry's two answers are both worse. Last-write-wins silently destroys the older fact.
 * Accumulate-everything (mem0 v3's explicit bet) keeps both and pushes the conflict into retrieval,
 * where it is invisible and unauditable — the user simply gets whichever one ranked higher today.
 * Neither ever tells anyone that the store believes two incompatible things.
 *
 * ## What this module does
 *
 *  1. **Detects** contradictory pairs among `MemoryRecord`s, reusing the guard's exported matching
 *     primitives (`normalizeTokens`, {@link MIN_SHARED_TOKENS}, {@link FINGERPRINT_JACCARD_THRESHOLD})
 *     rather than inventing a second, drifting law.
 *  2. **Briefs** a person: both statements, both provenances (who told us this, and when), the exact
 *     tokens that differ, and the question to answer. `machineCanDecide` is a field, and it is
 *     always `false` — the module states its own limit in its output.
 *
 * Adjudication — the human-only authority gate, the receipt, the bi-temporal edge it writes, and the
 * as-of read — lives next door in `memory-contradiction-resolve.ts`, because detecting a conflict and
 * RESOLVING one are different concerns with different authority.
 */

import {
  FINGERPRINT_JACCARD_THRESHOLD,
  MIN_SHARED_TOKENS,
  normalizeTokens
} from "./guards/index.js";
import { hashCanonical } from "./event-log/index.js";
import { conversationFactData, readConversationFactValidity } from "./extract/conversation-facts.js";
import { readMemoryProvenance } from "./memory-provenance.js";
import { MEMORY_TEMPORAL_METADATA_KEY } from "./temporal/types.js";
import type { MemoryRecord } from "./types.js";

/** Version identifier stamped on memory contradiction review briefs. */
export const OMEGA_MEMORY_CONTRADICTION_REVIEW_PROTOCOL = "omega-memory-contradiction-review/v1" as const;

/** One side of a contradiction, with everything a reviewer needs to judge it. */
export interface ContradictionSide {
  readonly recordId: string;
  readonly content: string;
  readonly recordedAt: string;
  readonly importance: number;
  /** Who wrote it, from the provenance header. `undefined` when the write was never attributed. */
  readonly writer?: string;
  readonly writeSource?: string;
  readonly sessionId?: string;
  /** True when nothing attests the author — itself a reason to distrust this side. */
  readonly unattributed: boolean;
}

/** Human review choices for a conflicting pair, including escalation that leaves it unresolved. */
export type ContradictionResolution =
  | "newer_supersedes_older"
  | "older_stands_reject_newer"
  | "both_valid_different_context"
  | "both_wrong_reject_both"
  | "escalate";

/** A contradiction, written up for a human. */
export interface ContradictionBrief {
  readonly id: string;
  readonly protocol: typeof OMEGA_MEMORY_CONTRADICTION_REVIEW_PROTOCOL;
  readonly scope: string;
  /**
   * `content-key` when both sides declared the same subject key; `fact-validity` (opt-in `factValidity`) when two conversation facts hold
   * different values of one attribute with no recorded order; otherwise `token-fingerprint`.
   */
  readonly basis: "content-key" | "token-fingerprint" | "fact-validity";
  readonly subjectKey: string;
  /** Token-set overlap. Absent on the keyed path, which does not need it. */
  readonly overlap?: number;
  readonly older: ContradictionSide;
  readonly newer: ContradictionSide;
  /** Tokens present on one side only — the literal difference a person is being asked about. */
  readonly onlyInOlder: readonly string[];
  readonly onlyInNewer: readonly string[];
  /** The question to put to the person, in their words, not the system's. */
  readonly question: string;
  readonly options: readonly ContradictionResolution[];
  /**
   * Always `false`, deliberately. Succession and contradiction are indistinguishable from the text,
   * and a module that claimed otherwise would be the exact failure `contradiction.ts` warns about.
   */
  readonly machineCanDecide: false;
}

/** Filters, overlap threshold, resolution links, and output cap for building the human contradiction queue. */
export interface BuildContradictionQueueOptions {
  /** Only compare records in these scopes. Default: every scope present. */
  readonly scopes?: readonly string[];
  /** Overlap floor. Default {@link FINGERPRINT_JACCARD_THRESHOLD}. */
  readonly minOverlap?: number;
  /**
   * Skip superseded records: a top-level `metadata.supersededBy`, or a bi-temporal envelope
   * (`metadata.omegaTemporal`) whose `supersededBy` is set. Default `true`.
   */
  readonly skipSuperseded?: boolean;
  /**
   * The store's links (`listLinks()` on a `MemoryConnector`). A pair joined by a resolution link that
   * `applyMemoryContradictionResolution` wrote is not briefed again, whatever the verdict, except
   * `escalate`, which leaves the pair unresolved and queued. Without links, resolved pairs come back.
   */
  readonly links?: readonly ContradictionResolutionLinkLike[];
  /** Stop after this many briefs; the rest wait for the next build. */
  readonly maxBriefs?: number;
  /**
   * Own data `true` only: two open conversation facts of one subject and attribute with different values and no recorded order
   * (equal source instant, no distinct turn index, no correction) are briefed as `fact-validity`. Proposals only; nothing is applied.
   */
  readonly factValidity?: boolean;
}

/**
 * Find contradictory pairs among records and write each one up for a person.
 *
 * Same-scope only (a workspace fact and an org fact are not necessarily in conflict), and pairwise:
 * O(n^2) in the compared set, which is right for a review queue a human will read and wrong for a
 * hot path — this is deliberately not on one.
 */
export function buildMemoryContradictionQueue(
  records: readonly MemoryRecord[],
  options: BuildContradictionQueueOptions = {}
): ContradictionBrief[] {
  const minOverlap = options.minOverlap ?? FINGERPRINT_JACCARD_THRESHOLD;
  const skipSuperseded = options.skipSuperseded ?? true;
  const resolved = resolvedPairKeys(options.links ?? []);
  const factValidity = conversationFactData(options, "factValidity") === true;
  const pool = records
    .filter((record) => options.scopes === undefined || options.scopes.includes(record.scope))
    .filter((record) => !skipSuperseded || !isSuperseded(record))
    .slice()
    .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt) || left.id.localeCompare(right.id));

  const briefs: ContradictionBrief[] = [];
  const maxBriefs = options.maxBriefs ?? 100;
  for (let i = 0; i < pool.length; i += 1) {
    for (let j = i + 1; j < pool.length; j += 1) {
      if (briefs.length >= maxBriefs) return briefs;
      const older = pool[i];
      const newer = pool[j];
      if (older === undefined || newer === undefined || older.scope !== newer.scope) continue;
      if (resolved.has(pairKey(older.id, newer.id))) continue;
      const brief = compare(older, newer, minOverlap, factValidity);
      if (brief !== undefined) briefs.push(brief);
    }
  }
  return briefs;
}

/** The fields of a `MemoryLink` the queue reads to recognise a person's resolution. */
export interface ContradictionResolutionLinkLike {
  readonly sourceId: string;
  readonly targetId: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

function pairKey(left: string, right: string): string {
  return left < right ? `${left}\u0000${right}` : `${right}\u0000${left}`;
}

function resolvedPairKeys(links: readonly ContradictionResolutionLinkLike[]): Set<string> {
  const keys = new Set<string>();
  for (const link of links) {
    const metadata = link.metadata;
    if (metadata?.protocol !== OMEGA_MEMORY_CONTRADICTION_REVIEW_PROTOCOL) continue;
    if (metadata.resolution === "escalate" || metadata.escalated === true) continue;
    keys.add(pairKey(link.sourceId, link.targetId));
  }
  return keys;
}

function isSuperseded(record: MemoryRecord): boolean {
  if (record.metadata?.supersededBy !== undefined) return true;
  const envelope = record.metadata?.[MEMORY_TEMPORAL_METADATA_KEY];
  return (
    envelope !== null &&
    typeof envelope === "object" &&
    !Array.isArray(envelope) &&
    typeof (envelope as Record<string, unknown>).supersededBy === "string"
  );
}

function contentKeyOf(record: MemoryRecord): string | undefined {
  const key = record.metadata?.contentKey;
  return typeof key === "string" && key.length > 0 ? key : undefined;
}

/**
 * Two conversation facts, same subject and attribute, different values, both open, with nothing that orders them: the same source
 * instant, no distinct turn index and no correction. Anything ordered is a change over time, not a conflict to propose.
 */
function unorderedFactValidityKey(older: MemoryRecord, newer: MemoryRecord): string | undefined {
  const a = readConversationFactValidity(older), b = readConversationFactValidity(newer);
  if (a === undefined || b === undefined || a.subjectKey !== b.subjectKey || a.attributeKey !== b.attributeKey || a.valueKey === b.valueKey ||
    a.validTo !== undefined || b.validTo !== undefined || a.validFrom !== b.validFrom) return undefined;
  const turn = (record: MemoryRecord) => conversationFactData(conversationFactData(conversationFactData(record, "metadata"), "source"), "turnIndex");
  const status = (record: MemoryRecord) => conversationFactData(conversationFactData(conversationFactData(record, "metadata"), "fact"), "assertionStatus");
  const [turnA, turnB] = [turn(older), turn(newer)];
  if (typeof turnA === "number" && typeof turnB === "number" && turnA !== turnB) return undefined;
  if (status(older) === "corrected" || status(newer) === "corrected") return undefined;
  return `${a.subjectKey}|${a.attributeKey}`;
}

function compare(older: MemoryRecord, newer: MemoryRecord, minOverlap: number, factValidity = false): ContradictionBrief | undefined {
  const olderTokens = new Set(normalizeTokens(older.content));
  const newerTokens = new Set(normalizeTokens(newer.content));
  const shared = [...newerTokens].filter((token) => olderTokens.has(token));
  const onlyInOlder = [...olderTokens].filter((token) => !newerTokens.has(token)).sort();
  const onlyInNewer = [...newerTokens].filter((token) => !olderTokens.has(token)).sort();

  const factKey = factValidity ? unorderedFactValidityKey(older, newer) : undefined;
  if (factKey !== undefined) return brief(older, newer, "fact-validity", hashCanonical([factKey]).slice(0, 16), undefined, onlyInOlder, onlyInNewer);

  const olderKey = contentKeyOf(older);
  const newerKey = contentKeyOf(newer);
  const keyed = olderKey !== undefined && olderKey === newerKey;
  if (keyed) {
    // A declared subject key is authoritative: same subject + different words = a real conflict.
    if (normalizeTokens(older.content).join(" ") === normalizeTokens(newer.content).join(" ")) {
      return undefined;
    }
    return brief(older, newer, "content-key", olderKey, undefined, onlyInOlder, onlyInNewer);
  }

  if (olderTokens.size < MIN_SHARED_TOKENS || newerTokens.size < MIN_SHARED_TOKENS) return undefined;
  const unionSize = olderTokens.size + newerTokens.size - shared.length;
  const overlap = unionSize === 0 ? 0 : shared.length / unionSize;
  // BOTH sides must carry something the other lacks: a pure elaboration is not a contradiction.
  if (shared.length < MIN_SHARED_TOKENS || overlap < minOverlap || onlyInOlder.length === 0 || onlyInNewer.length === 0) {
    return undefined;
  }
  const subjectKey = hashCanonical([...shared].sort()).slice(0, 16);
  return brief(older, newer, "token-fingerprint", subjectKey, Math.round(overlap * 1000) / 1000, onlyInOlder, onlyInNewer);
}

function brief(
  older: MemoryRecord,
  newer: MemoryRecord,
  basis: "content-key" | "token-fingerprint" | "fact-validity",
  subjectKey: string,
  overlap: number | undefined,
  onlyInOlder: readonly string[],
  onlyInNewer: readonly string[]
): ContradictionBrief {
  return {
    id: `contra_${hashCanonical([older.id, newer.id]).slice(0, 16)}`,
    protocol: OMEGA_MEMORY_CONTRADICTION_REVIEW_PROTOCOL,
    scope: older.scope,
    basis,
    subjectKey,
    ...(overlap !== undefined ? { overlap } : {}),
    older: sideOf(older),
    newer: sideOf(newer),
    onlyInOlder,
    onlyInNewer,
    question: basis === "fact-validity" ?
      `Memory holds two different values of the same fact, stated at the same time with no recorded order.\n` +
      `  FIRST (${older.updatedAt}): ${older.content}\n` +
      `  SECOND (${newer.updatedAt}): ${newer.content}\n` +
      `Did one replace the other, or is one of them WRONG? The records do not say, and guessing would either destroy a fact or keep a false one.` :
      `Memory holds two incompatible statements about the same subject.\n` +
      `  OLDER (${older.updatedAt}): ${older.content}\n` +
      `  NEWER (${newer.updatedAt}): ${newer.content}\n` +
      `Did this CHANGE (the newer one supersedes the older from some date), or is one of them WRONG? ` +
      `The system cannot tell these apart from the text, and guessing would either destroy a fact or keep a false one.`,
    options: [
      "newer_supersedes_older",
      "older_stands_reject_newer",
      "both_valid_different_context",
      "both_wrong_reject_both",
      "escalate"
    ],
    machineCanDecide: false
  };
}

function sideOf(record: MemoryRecord): ContradictionSide {
  const provenance = readMemoryProvenance(record);
  return {
    recordId: record.id,
    content: record.content,
    recordedAt: record.updatedAt,
    importance: record.importance,
    ...(provenance?.writerAgentId !== undefined ? { writer: provenance.writerAgentId } : {}),
    ...(provenance?.source !== undefined ? { writeSource: provenance.source } : {}),
    ...(provenance != null && ownField(provenance, "sessionId") !== undefined ? { sessionId: ownField(provenance, "sessionId")! } : {}),
    unattributed: provenance === undefined
  };
}

/** The queue rendered for a person. */
export function formatContradictionBrief(brief: ContradictionBrief): string {
  return [
    `contradiction ${brief.id} [${brief.scope}] basis=${brief.basis}${brief.overlap !== undefined ? ` overlap=${brief.overlap}` : ""}`,
    brief.question,
    `  differs: older-only [${brief.onlyInOlder.join(", ")}] | newer-only [${brief.onlyInNewer.join(", ")}]`,
    `  older written by: ${brief.older.unattributed ? "UNATTRIBUTED" : `${brief.older.writeSource ?? "?"}/${brief.older.writer ?? "?"}`}`,
    `  newer written by: ${brief.newer.unattributed ? "UNATTRIBUTED" : `${brief.newer.writeSource ?? "?"}/${brief.newer.writer ?? "?"}`}`,
    `  machineCanDecide: ${brief.machineCanDecide}`,
    `  options: ${brief.options.join(" | ")}`
  ].join("\n");
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "./internal/own-fields.js";
