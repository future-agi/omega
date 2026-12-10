import { lexicalTokens } from "./lexical/tokenize.js";
import { classifyMemoryDialogueSurface, promoteReplyRanking } from "./memory-reply-promotion.js";
import type { MemoryReplyCandidate, MemoryReplyPromotion, MemoryReplyPromotionResult } from "./memory-reply-promotion.js";

export interface MemoryReplyQueryGatePolicy {
  /** Only an own data field equal to true enables this experimental helper. Default: off. */
  readonly enabled?: boolean;
  /** Protect this leading window; replies already inside it are left alone. Default: 10. */
  readonly window?: number;
}
const STOP = new Set("a an the and or of to in on at for from by with as is are was were be been do does did have has had will would can could who what when where why how which this that it its he his she her they their we our you your i my".split(" "));

/**
 * Proposed lexical rule, NOT benchmark-validated: require >=2 distinct query terms with df <= N/4,
 * ALL present in the leading ASK's body. Zero-df terms therefore veto rather than invent evidence.
 * Statistics use ONLY this already-admitted pool, without speaker labels, metadata or gold labels.
 * A matching token at the window boundary vetoes displacement; this is not a gold-evidence guarantee.
 * Only the first anchor is eligible; use the caller's existing same-stream successor relation.
 * No IO, mutation, model or default flip. Preserve objects, rank one and the full candidate multiset.
 */
export function promoteQuerySpecificReplyRanking<T extends MemoryReplyCandidate>(
  candidates: readonly T[], successorOf: (id: string) => string | undefined,
  query: string, policy: MemoryReplyQueryGatePolicy = {}
): MemoryReplyPromotionResult<T> {
  const unchanged = { ordered: candidates, promotions: new Map<string, MemoryReplyPromotion>() };
  if (ownData(policy, "enabled") !== true || candidates.length < 2 || typeof query !== "string") return unchanged;
  const window = ownData(policy, "window") ?? 10;
  if (typeof window !== "number" || !Number.isSafeInteger(window) || window < 2) return unchanged;
  const wanted = new Set(lexicalTokens(query).filter((term) => !STOP.has(term)));
  if (wanted.size < 2) return unchanged;
  const rows: { id: string; content: string; source: T; terms: Set<string> }[] = [];
  const seen = new Set<string>(), frequencies = new Map<string, number>();
  for (const source of candidates) {
    const id = ownData(source, "id"), content = ownData(source, "content");
    if (typeof id !== "string" || !id || seen.has(id) || typeof content !== "string") return unchanged;
    seen.add(id);
    const surface = classifyMemoryDialogueSurface(content);
    const body = surface.speaker === undefined ? content : content.slice(content.indexOf(":") + 1);
    const terms = new Set(lexicalTokens(body));
    for (const term of terms) if (wanted.has(term)) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
    rows.push({ id, content, source, terms });
  }
  const anchor = rows[0]!;
  if (!classifyMemoryDialogueSurface(anchor.content).ask) return unchanged;
  const rare = [...wanted].filter((term) => (frequencies.get(term) ?? 0) * 4 <= rows.length);
  if (rare.length < 2 || !rare.every((term) => anchor.terms.has(term))) return unchanged;
  const replyId = successorOf(anchor.id);
  const replyIndex = rows.findIndex((entry) => entry.id === replyId);
  const cutoff = Math.min(window, rows.length);
  if (replyIndex < cutoff) return unchanged; // Includes absent, self and already-in-window replies.
  if ([...wanted].some((term) => rows[cutoff - 1]!.terms.has(term))) return unchanged;
  // Reuse the existing splice and stamp, on own-data snapshots rather than caller field reads.
  const result = promoteReplyRanking(rows, () => replyId, { anchors: 1, requireSpeakerChange: false });
  return { ordered: result.ordered.map((entry) => entry.source), promotions: result.promotions };
}

/** Missing, inherited and accessor fields are absent; getters cannot supply opt-in or evidence. */
function ownData(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field !== undefined && Object.hasOwn(field, "value") ? field.value : undefined;
}
