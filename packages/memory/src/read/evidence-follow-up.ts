import type { MemoryQuery, MemorySearchResult } from "../types.js";

/** Authorized original bytes, not a record summary. Offsets are UTF-8 byte offsets. */
export interface EvidenceSpan {
  readonly recordId: string;
  readonly sourceId: string;
  readonly version: string;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly citation: string;
}
export interface PackedEvidence<Context> {
  readonly context: Context;
  /** Exact offered span objects surviving live validation and citation-inclusive packing. */
  readonly evidence: readonly EvidenceSpan[];
  readonly used: number;
}
export interface MissingEvidenceRequirement { readonly id: string }
export type FollowUpStop = "disabled" | "sufficient" | "empty" | "cancelled"
  | "budget-exhausted" | "follow-up-limit" | "repeated-query" | "no-new-evidence";
export interface FollowUpRequest<Context> {
  readonly enabled?: boolean | undefined;
  readonly originalQuery: MemoryQuery;
  readonly initial: PackedEvidence<Context>;
  readonly requirements: readonly MissingEvidenceRequirement[];
  readonly followUpQuery: string;
  /** Prior attempts must share the original query's authority and time policy. */
  readonly priorQueries: readonly string[];
  readonly answerBudget: number;
  readonly signal?: AbortSignal | undefined;
  readonly consumeWork: () => boolean;
  readonly searchFollowUp: (query: MemoryQuery) => Promise<readonly MemorySearchResult[]>;
  readonly isAdmitted: (hit: MemorySearchResult, query: MemoryQuery) => boolean;
  readonly openCitedSpan: (hit: MemorySearchResult, signal?: AbortSignal) => Promise<EvidenceSpan | undefined>;
  readonly packAndValidate: (evidence: readonly EvidenceSpan[], budget: number) => PackedEvidence<Context>;
  readonly assessPacked: (packed: PackedEvidence<Context>, requirements: readonly MissingEvidenceRequirement[]) => readonly string[];
}
export interface FollowUpResult<Context> {
  readonly packed: PackedEvidence<Context>;
  readonly resolved: readonly string[];
  readonly unresolved: readonly string[];
  readonly searches: number;
  readonly opens: number;
  readonly adopted: number;
  readonly reason: FollowUpStop;
}

const normalize = (query: string): string => query.trim().replace(/\s+/g, " ");
const key = (span: EvidenceSpan): string => [span.sourceId, span.version, span.start, span.end].map((part) => JSON.stringify(part)).join(",");

/** Count-only cut B: A plus repeated-query and span-aware evidence-progress paths.
 * Required adapters own source authorization, live validation and accurate packing.
 * Inputs/adapters are trusted; error recovery and bounded async waiting are deferred.
 * Cancellation is cooperative at await boundaries, not interruption of pending work.
 */
export async function composeEvidenceFollowUp<Context>(r: FollowUpRequest<Context>): Promise<FollowUpResult<Context>> {
  const ids = r.requirements.map((item) => item.id);
  let packed = r.initial;
  let resolved: string[] = [];
  let searches = 0, opens = 0, adopted = 0;
  const finish = (reason: FollowUpStop): FollowUpResult<Context> => ({ packed, resolved,
    unresolved: ids.filter((id) => !resolved.includes(id)), searches, opens, adopted, reason });
  if (r.enabled !== true) return finish("disabled");
  if (r.signal?.aborted) return finish("cancelled");
  const offered = [...new Map(r.initial.evidence.map((item) => [key(item), item])).values()];
  const initialKeys = new Set(offered.map(key));
  const seenSpans = new Set(initialKeys);
  const seenRecords = new Set<string>();
  const repack = (): void => {
    packed = r.packAndValidate(offered, r.answerBudget);
    const assessed = r.assessPacked(packed, r.requirements);
    resolved = ids.filter((id) => assessed.includes(id));
    adopted = packed.evidence.filter((item) => !initialKeys.has(key(item))).length;
  };
  repack();
  const text = normalize(r.followUpQuery);
  if (!text) return finish("empty");
  if ([r.originalQuery.text, ...r.priorQueries].some((query) => normalize(query) === text)) return finish("repeated-query");
  const limit = Math.min(r.originalQuery.limit ?? 8, 8);
  if (!Number.isSafeInteger(limit) || limit <= 0 || r.answerBudget === 0 || !r.consumeWork()) {
    return finish("budget-exhausted");
  }
  searches++;
  const hits = await r.searchFollowUp({ ...r.originalQuery, text, limit });
  if (r.signal?.aborted) return finish("cancelled");
  repack();
  if (!hits.length) return finish("empty");
  const previouslyResolved = resolved.length;
  let packingDropped = false;
  for (const hit of hits.slice(0, limit)) {
    if (seenRecords.has(hit.record.id)) continue;
    seenRecords.add(hit.record.id);
    if (!r.isAdmitted(hit, r.originalQuery)) continue;
    if (!r.consumeWork()) return finish("budget-exhausted");
    opens++;
    const span = await r.openCitedSpan(hit, r.signal);
    if (r.signal?.aborted) return finish("cancelled");
    if (!span || span.recordId !== hit.record.id) continue;
    const identity = key(span);
    if (seenSpans.has(identity)) continue;
    seenSpans.add(identity);
    offered.push(span);
    repack();
    packingDropped ||= !packed.evidence.includes(span);
    if (resolved.length === ids.length) return finish("sufficient");
  }
  if (packingDropped && adopted === 0 && packed.used >= r.answerBudget) return finish("budget-exhausted");
  return finish(resolved.length > previouslyResolved ? "follow-up-limit" : "no-new-evidence");
}
