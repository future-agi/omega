import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import type { OmegaInteractiveWorkerSession, OmegaInteractiveWorkerTurn } from "./delegated-work.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * `omega-interactive-worker-transcript-compaction/v0` is the product-neutral primitive
 * that compresses a long interactive/terminal-worker transcript into a bounded, typed
 * artifact for context management, supervisor handoff, and main-worker negotiation.
 *
 * Long-lived terminal workers accumulate many turns (inspect -> edit -> test -> report).
 * Replaying the full transcript into a model context, a peer worker, or a negotiation is
 * wasteful and eventually impossible. This artifact keeps the most recent turns verbatim
 * (where the live state is) and rolls the older turns up into deterministic aggregates,
 * while NEVER dropping the evidence/artifact references or the failure/block "key events"
 * that a supervisor or peer needs to act safely. The result is a compact, replay-safe
 * summary that threads into the existing interactive-worker session / mailbox fabric.
 *
 * Core stays pure: this operates on already-captured {@link OmegaInteractiveWorkerTurn}
 * records (or any structural subset of them), so it is fully unit-testable without a live
 * worker, and the artifact is identical regardless of which worker engine produced the turns.
 */
export const OMEGA_INTERACTIVE_WORKER_TRANSCRIPT_COMPACTION_PROTOCOL =
  "omega-interactive-worker-transcript-compaction/v0" as const;

/** Default number of most-recent turns kept verbatim. */
export const OMEGA_TRANSCRIPT_COMPACTION_DEFAULT_KEEP_RECENT = 8;

/** Default cap (bytes) on each retained turn's contentSummary; older bytes are counted, not stored. */
export const OMEGA_TRANSCRIPT_COMPACTION_DEFAULT_MAX_SUMMARY_BYTES = 2_000;

/** The structural subset of an interactive-worker turn this primitive consumes. */
export type OmegaTranscriptTurnInput = Pick<
  OmegaInteractiveWorkerTurn,
  "sequence" | "at" | "direction" | "kind" | "intent" | "status" | "contentSummary" | "evidenceRefs" | "artifactRefs"
>;

export interface OmegaRetainedTranscriptTurn {
  readonly sequence: number;
  readonly at: string;
  readonly direction: string;
  readonly kind: string;
  readonly intent: string;
  readonly status: string;
  readonly contentSummary: string;
  readonly contentTruncated?: boolean;
  readonly evidenceRefs: readonly string[];
  readonly artifactRefs: readonly string[];
}

export interface OmegaTranscriptKeyEvent {
  readonly sequence: number;
  readonly at: string;
  readonly kind: string;
  readonly status: string;
  readonly reason: "failed" | "blocked" | "carried_artifacts";
  readonly contentSummary: string;
}

export interface OmegaTranscriptCompactionRollup {
  readonly fromSequence: number;
  readonly toSequence: number;
  readonly byKind: Record<string, number>;
  readonly byDirection: Record<string, number>;
  readonly byIntent: Record<string, number>;
  readonly byStatus: Record<string, number>;
  readonly keyEvents: readonly OmegaTranscriptKeyEvent[];
  readonly preservedEvidenceRefs: readonly string[];
  readonly preservedArtifactRefs: readonly string[];
  readonly elidedContentSummaryBytes: number;
}

export interface OmegaTranscriptCompactionStats {
  readonly originalContentBytes: number;
  readonly retainedContentBytes: number;
  /** retainedContentBytes / originalContentBytes, in [0,1]; 1 when nothing was compacted. */
  readonly compressionRatio: number;
}

export interface OmegaInteractiveWorkerTranscriptCompaction {
  readonly protocol: typeof OMEGA_INTERACTIVE_WORKER_TRANSCRIPT_COMPACTION_PROTOCOL;
  readonly compactionId: string;
  readonly fingerprint: string;
  readonly sessionId: string;
  readonly at: string;
  readonly totalTurns: number;
  readonly retainedTurnCount: number;
  readonly compactedTurnCount: number;
  readonly retained: readonly OmegaRetainedTranscriptTurn[];
  readonly rollup?: OmegaTranscriptCompactionRollup;
  readonly stats: OmegaTranscriptCompactionStats;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaInteractiveWorkerTranscriptCompactionInput {
  readonly sessionId: string;
  readonly turns: readonly OmegaTranscriptTurnInput[];
  readonly keepRecent?: number;
  readonly maxSummaryBytes?: number;
  readonly at?: string;
  readonly compactionId?: string;
  readonly metadata?: JsonObject;
}

/**
 * Build a transcript-compaction artifact. Keeps the last `keepRecent` turns (by sequence
 * order) verbatim (contentSummary truncated to `maxSummaryBytes`) and rolls the rest into
 * deterministic aggregates that preserve every evidence/artifact ref and every failure/block.
 */
export function createOmegaInteractiveWorkerTranscriptCompaction(
  input: CreateOmegaInteractiveWorkerTranscriptCompactionInput
): OmegaInteractiveWorkerTranscriptCompaction {
  const keepRecent = Math.max(0, input.keepRecent ?? OMEGA_TRANSCRIPT_COMPACTION_DEFAULT_KEEP_RECENT);
  const maxSummaryBytes = Math.max(0, input.maxSummaryBytes ?? OMEGA_TRANSCRIPT_COMPACTION_DEFAULT_MAX_SUMMARY_BYTES);
  const at = input.at ?? nowIso();

  // Order by sequence ascending so "recent" is unambiguous regardless of input order.
  const ordered = [...input.turns].sort((a, b) => a.sequence - b.sequence);
  const splitAt = Math.max(0, ordered.length - keepRecent);
  const compacted = ordered.slice(0, splitAt);
  const recent = ordered.slice(splitAt);

  const originalContentBytes = ordered.reduce((sum, turn) => sum + byteLength(turn.contentSummary), 0);

  const retained: OmegaRetainedTranscriptTurn[] = recent.map((turn) => {
    const { text, truncated } = truncateToBytes(turn.contentSummary, maxSummaryBytes);
    return cleanObject<OmegaRetainedTranscriptTurn>({
      sequence: turn.sequence,
      at: turn.at,
      direction: turn.direction,
      kind: turn.kind,
      intent: turn.intent,
      status: turn.status,
      contentSummary: text,
      ...(truncated ? { contentTruncated: true } : {}),
      evidenceRefs: [...turn.evidenceRefs],
      artifactRefs: [...turn.artifactRefs]
    });
  });
  const retainedContentBytes = retained.reduce((sum, turn) => sum + byteLength(turn.contentSummary), 0);

  const rollup = compacted.length > 0 ? buildRollup(compacted) : undefined;

  const compressionRatio = originalContentBytes === 0 ? 1 : round4(retainedContentBytes / originalContentBytes);

  const shape = cleanObject({
    protocol: OMEGA_INTERACTIVE_WORKER_TRANSCRIPT_COMPACTION_PROTOCOL,
    sessionId: input.sessionId,
    totalTurns: ordered.length,
    retainedTurnCount: retained.length,
    compactedTurnCount: compacted.length,
    retained,
    rollup,
    stats: { originalContentBytes, retainedContentBytes, compressionRatio },
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  });
  const fingerprint = stableFingerprint(shape as JsonValue);

  return cleanObject<OmegaInteractiveWorkerTranscriptCompaction>({
    ...(shape as JsonObject),
    compactionId: input.compactionId ?? `worker-transcript-${fingerprint.slice(0, 16)}`,
    fingerprint,
    at
  });
}

export interface CompactInteractiveWorkerSessionOptions {
  readonly keepRecent?: number;
  readonly maxSummaryBytes?: number;
  readonly at?: string;
  readonly compactionId?: string;
  readonly metadata?: JsonObject;
}

/**
 * Producer bridge: compact a real {@link OmegaInteractiveWorkerSession} directly. The session's
 * `turns` already satisfy the compaction input, so this consumes the real session primitive —
 * the natural way a supervisor compacts a long live transcript before handoff/negotiation.
 */
export function compactOmegaInteractiveWorkerSession(
  session: OmegaInteractiveWorkerSession,
  options: CompactInteractiveWorkerSessionOptions = {}
): OmegaInteractiveWorkerTranscriptCompaction {
  return createOmegaInteractiveWorkerTranscriptCompaction({
    sessionId: session.sessionId,
    turns: session.turns,
    ...options
  });
}

export function omegaInteractiveWorkerTranscriptCompactionToJson(
  compaction: OmegaInteractiveWorkerTranscriptCompaction
): JsonObject {
  return cleanObject(compaction);
}

export function summarizeOmegaInteractiveWorkerTranscriptCompaction(
  compaction: OmegaInteractiveWorkerTranscriptCompaction
): JsonObject {
  return cleanObject({
    protocol: compaction.protocol,
    compactionId: compaction.compactionId,
    sessionId: compaction.sessionId,
    totalTurns: compaction.totalTurns,
    retainedTurnCount: compaction.retainedTurnCount,
    compactedTurnCount: compaction.compactedTurnCount,
    compressionRatio: compaction.stats.compressionRatio,
    keyEvents: compaction.rollup?.keyEvents.length ?? 0,
    preservedEvidenceRefs: compaction.rollup?.preservedEvidenceRefs.length ?? 0,
    preservedArtifactRefs: compaction.rollup?.preservedArtifactRefs.length ?? 0
  });
}

export function isOmegaInteractiveWorkerTranscriptCompaction(
  value: unknown
): value is OmegaInteractiveWorkerTranscriptCompaction {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_INTERACTIVE_WORKER_TRANSCRIPT_COMPACTION_PROTOCOL &&
    typeof value.fingerprint === "string" &&
    typeof value.sessionId === "string" &&
    Array.isArray(value.retained)
  );
}

export function parseOmegaInteractiveWorkerTranscriptCompaction(
  value: unknown
): OmegaInteractiveWorkerTranscriptCompaction {
  if (!isOmegaInteractiveWorkerTranscriptCompaction(value)) {
    throw new Error("Value is not a valid omega-interactive-worker-transcript-compaction/v0 artifact.");
  }
  return value;
}

function buildRollup(compacted: readonly OmegaTranscriptTurnInput[]): OmegaTranscriptCompactionRollup {
  const byKind: Record<string, number> = {};
  const byDirection: Record<string, number> = {};
  const byIntent: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  const evidence = new Set<string>();
  const artifacts = new Set<string>();
  const keyEvents: OmegaTranscriptKeyEvent[] = [];
  let elidedContentSummaryBytes = 0;

  for (const turn of compacted) {
    bump(byKind, turn.kind);
    bump(byDirection, turn.direction);
    bump(byIntent, turn.intent);
    bump(byStatus, turn.status);
    for (const ref of turn.evidenceRefs) evidence.add(ref);
    for (const ref of turn.artifactRefs) artifacts.add(ref);
    elidedContentSummaryBytes += byteLength(turn.contentSummary);

    const reason = keyEventReason(turn);
    if (reason) {
      keyEvents.push(
        cleanObject<OmegaTranscriptKeyEvent>({
          sequence: turn.sequence,
          at: turn.at,
          kind: turn.kind,
          status: turn.status,
          reason,
          contentSummary: truncateToBytes(turn.contentSummary, 400).text
        })
      );
    }
  }

  return {
    fromSequence: compacted[0]!.sequence,
    toSequence: compacted[compacted.length - 1]!.sequence,
    byKind,
    byDirection,
    byIntent,
    byStatus,
    keyEvents,
    preservedEvidenceRefs: [...evidence].sort(),
    preservedArtifactRefs: [...artifacts].sort(),
    elidedContentSummaryBytes
  };
}

function keyEventReason(turn: OmegaTranscriptTurnInput): OmegaTranscriptKeyEvent["reason"] | undefined {
  if (turn.status === "failed") return "failed";
  if (turn.status === "blocked") return "blocked";
  if (turn.artifactRefs.length > 0) return "carried_artifacts";
  return undefined;
}

function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** UTF-8-safe truncation to at most `maxBytes`; never splits a multibyte char. */
function truncateToBytes(value: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: "", truncated: value.length > 0 };
  if (byteLength(value) <= maxBytes) return { text: value, truncated: false };
  let end = Math.min(value.length, maxBytes);
  while (end > 0 && byteLength(value.slice(0, end)) > maxBytes) end -= 1;
  return { text: textStart(value, end), truncated: true };
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
import { textStart } from "./society-text-cut.js";
