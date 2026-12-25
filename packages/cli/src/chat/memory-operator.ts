/**
 * Shared memory verbs for TUI live-controller and line-mode transparency.
 * One list / remember / forget / search contract so the two surfaces cannot drift.
 * Does not rewrite the core memory store.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { hasOtherOwner } from "./own-project-memories.js";
import type { JsonObject, MemoryRecord, MemoryStore } from "@omega/core";
import { checkMemoryDurability, maskedMemoryWrite, verifiablyDeleteMemory } from "@omega/core";
import { formatLivingMemoryStatusLine, type LivingMemoryTelemetry } from "./living-memory-bridge.js";
import { ownField } from "../own-fields.js"; import { chatUserMayUse, countNamedUserRecords, unfilteredChatMemory } from "./chat-user-memory.js"; import { memoryFileProblem } from "../memory-file-problem.js";
import { eraseForgottenFiles, type ChatFilesPlace } from "./forget-original-files.js";
import { resolveMemoryStorePath } from "./memory-store-path.js";

export const MEMORY_USER_FACT_TAG = "user-fact";
export const FORGET_MAX_MATCHES = 5;
export const MEMORY_SEARCH_LIMIT = 8;

function isPoisonMemoryWriteBlocked(error: unknown): boolean {
  if (error === null || (typeof error !== "object" && typeof error !== "function")
    || (error as { readonly code?: unknown }).code !== "MEMORY_WRITE_BLOCKED") {
    return false;
  }
  const blockedBy = (error as { readonly blockedBy?: unknown }).blockedBy;
  return Array.isArray(blockedBy) && blockedBy.some((detector) => (
    typeof detector === "string" && detector.startsWith("poison.")
  ));
}

export const TUI_MEMORY_JSON_UNSUPPORTED =
  "TUI does not print JSON receipts for /memory — use line-mode `omega chat --json`.";

export interface MemoryProjectScope {
  readonly projectId: string;
  readonly sessionId: string;
  readonly agentId: string;
  /** the chat's `--user`; facts go to scope "user" with this owner. Absent: no user. */
  readonly userId?: string;
  /** Where a forget finds the original files of ingested documents. Absent: it erases none, and says that one was kept. */
  readonly files?: ChatFilesPlace;
}

export type MemoryInspectKind = "fact" | "convention" | "session" | "other";

export interface MemoryInspectRow {
  readonly id: string;
  readonly content: string;
  readonly kind: MemoryInspectKind;
}

export function isUserFactRecord(record: Pick<MemoryRecord, "tags" | "metadata">): boolean {
  return record.tags.includes(MEMORY_USER_FACT_TAG) || record.metadata?.source === MEMORY_USER_FACT_TAG;
}

export function isLearnedConvention(record: MemoryRecord): boolean {
  return record.tags.includes("convention") || record.metadata?.learned === true;
}

export function memoryInspectKind(record: MemoryRecord): MemoryInspectKind {
  if (isUserFactRecord(record)) return "fact";
  if (isLearnedConvention(record)) return "convention";
  if (record.scope === "session") return "session";
  return "other";
}

export function recordBelongsToProject(record: MemoryRecord, ctx: MemoryProjectScope): boolean {
  if (record.agentId !== undefined && record.agentId !== ctx.agentId) {
    return false;
  }
  switch (record.scope) {
    case "workspace":
      return record.workspaceId !== undefined && record.workspaceId === ctx.projectId && chatUserMayUse(record, ownField(ctx, "userId"));
    case "session":
      return (record.sessionId === undefined || record.sessionId === ctx.sessionId) && ownerMatches(record, ctx);
    case "user":
      return ctx.userId !== undefined && record.ownerId === ctx.userId && record.workspaceId === ctx.projectId;
    default:
      return false;
  }
}

export async function listProjectMemoryRecords(
  store: MemoryStore,
  ctx: MemoryProjectScope
): Promise<MemoryRecord[]> {
  const all = await store.list();
  return all
    .filter((record) => recordBelongsToProject(record, ctx))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export function userFactContents(records: readonly MemoryRecord[]): string[] {
  return records
    .filter(isUserFactRecord)
    .map((record) => record.content)
    .filter((content) => content.length > 0);
}

export function toInspectRows(records: readonly MemoryRecord[]): MemoryInspectRow[] {
  return records.map((record) => ({
    id: record.id,
    content: record.content,
    kind: memoryInspectKind(record)
  }));
}

export async function rememberVerifiedUserFact(
  store: MemoryStore,
  fact: string,
  ctx: MemoryProjectScope,
  via: string
): Promise<{
  readonly ok: boolean;
  readonly content: string;
  readonly id?: string;
  readonly checkedAgainst?: string;
  readonly masked?: NonNullable<ReturnType<typeof maskedMemoryWrite>>;
  /**
   * WHICH failure this was. Before this field existed, a store that REFUSED the write and a store
   * that ACCEPTED it and then could not produce it again both returned a bare `{ ok: false }`, so
   * the surface had no way to tell them apart and reported every failure as a refusal. The second
   * case is the one a user most needs named: the product's own write path reported success and then
   * lost the fact.
   */
  readonly failure?: "empty" | "rejected" | "not-durable" | "poison-blocked"; /** The memory file's own reason, when that is what refused the write. */ readonly reason?: string; /** What the store threw. */ readonly error?: unknown;
}> {
  const content = fact.trim();
  if (content.length === 0) return { ok: false, content, failure: "empty" };
  try {
    const stored = await store.put({
      scope: ctx.userId !== undefined ? "user" : "workspace",
      ...(ctx.userId !== undefined ? { ownerId: ctx.userId } : {}),
      agentId: ctx.agentId,
      workspaceId: ctx.projectId,
      content,
      tags: [MEMORY_USER_FACT_TAG, "conversation"],
      importance: 0.9,
      metadata: { sessionId: ctx.sessionId, via }
    });
    const durability = await checkMemoryDurability(store, stored.id);
    const masked = maskedMemoryWrite(stored);
    return durability.durable
      ? { ok: true, content: stored.content, id: stored.id, checkedAgainst: durability.checkedAgainst, ...(masked !== undefined ? { masked } : {}) }
      : { ok: false, content, failure: "not-durable" };
  } catch (error) {
    const reason = memoryFileProblem(error)?.text; return { ok: false, content, failure: isPoisonMemoryWriteBlocked(error) ? "poison-blocked" : "rejected", error, ...(reason !== undefined ? { reason } : {}) };
  }
}

export interface ForgetFailure {
  readonly content: string;
  readonly id: string;
  /** Why the fact is still stored: the store threw, or answered that it did not delete the record. */
  readonly reason: string;
}

export interface ForgetTargetPlan {
  readonly direct: readonly MemoryRecord[];
  readonly derived: readonly MemoryRecord[];
  readonly all: readonly MemoryRecord[];
}

/** One erased memory. `mediaFiles` is what happened to the original file it was made from, as in the receipt of `omega memory delete --erase`. */
export interface ForgottenFact {
  readonly content: string;
  readonly proofSha256: string;
  /** False while an original file it was made from is kept, too. */
  readonly verified: boolean;
  readonly mediaFiles?: JsonObject[];
  /** Not a fact itself but made from one. */
  readonly derived?: true;
}

export interface ForgetReport {
  readonly erased: readonly ForgottenFact[];
  /** The original files, for the screen: a kept one is named with its path. Absent when there is none. */
  readonly fileLines?: readonly string[];
  /** Facts the operator asked to forget that are STILL in the store. Never silently dropped. */
  readonly failed: readonly ForgetFailure[];
  /** Full erased records captured immediately before deletion so `/forget undo` can restore them. */
  readonly snapshots?: readonly MemoryRecord[];
  /** Still stored: facts that came or changed after the user saw the list and said yes to it. Absent when there is none. */
  readonly kept?: readonly ShownMemory[];
}

/** A memory as the user saw it before saying yes. */
export type ShownMemory = Pick<MemoryRecord, "id" | "content">;

/** The one line about {@link ForgetReport.kept}. */
export function keptFactsLine(count: number): string {
  return `${count} fact${count === 1 ? "" : "s"} came or changed after the preview and ${count === 1 ? "was" : "were"} kept; /memory shows what remains.`;
}

export interface ForgetRestoreReport {
  readonly restored: readonly { readonly content: string; readonly id: string }[];
  readonly failed: readonly ForgetFailure[];
}

/**
 * Preview the exact records `/forget <query>` will erase without deleting anything.
 * Direct targets hold every word of the query (see {@link recordMatchesForgetQuery}); derived records are included
 * only when at least one direct user-fact matched, the derived record references an erased fact id or carries
 * the fact's content (see {@link derivedRecordCarriesFact}), AND it matches the query too, so `/forget` never
 * deletes records `/recall` would not surface.
 */
export async function planForgetTargets(
  store: MemoryStore,
  query: string,
  ctx: MemoryProjectScope
): Promise<ForgetTargetPlan> {
  const needle = query.trim();
  if (needle.length === 0) return { direct: [], derived: [], all: [] };
  const direct = await findForgetTargets(store, needle, ctx);
  const directIds = new Set(direct.map((record) => record.id));
  // A lesson says the fact in its own words, so half of an English query is enough for it; the small words of other languages are not known.
  const derivedMatches = /^[\x00-\x7f]*$/u.test(needle) ? recordMatchesRecallQuery : recordMatchesForgetQuery;
  const derived =
    direct.length === 0
      ? []
      : (await listProjectMemoryRecords(store, ctx)).filter((record) => {
          if (directIds.has(record.id) || isUserFactRecord(record)) return false;
          if (recordReferencesAnyId(record, directIds)) return true;
          if (!derivedMatches(record, needle)) return false;
          return direct.some((erasedFact) => derivedRecordCarriesFact(record, erasedFact));
        });
  return { direct, derived, all: [...direct, ...derived] };
}

/** Memories of ingested documents that match a `/forget` query. `/forget` erases remembered facts only, so its answer names these. */
export async function matchingDocumentMemories(store: MemoryStore, query: string, ctx: MemoryProjectScope): Promise<readonly MemoryRecord[]> {
  if (query.trim().length === 0) return [];
  const userId = ownField(ctx, "userId");
  return (await store.list())
    .filter((record) => ownField(record, "workspaceId") === ctx.projectId && (record.scope !== "user" || (userId !== undefined && ownField(record, "ownerId") === userId)))
    .filter((record) => isDocumentMemory(record) && !hasOtherOwner(record, userId) && recordMatchesRecallQuery(record, query));
}

function isDocumentMemory(record: MemoryRecord): boolean {
  const ingest = record.metadata?.ingest;
  return typeof ingest === "object" && ingest !== null && !Array.isArray(ingest) && typeof ownField(ingest, "documentId") === "string";
}

const DOCUMENT_MEMORIES_SHOWN = 5;

/** What `/forget` answers when no remembered fact matches and `documents` do. */
export function documentMemoriesLines(query: string, documents: readonly MemoryRecord[], files: ChatFilesPlace | undefined): readonly string[] {
  const one = documents.length === 1, more = documents.length - DOCUMENT_MEMORIES_SHOWN;
  const store = files === undefined ? undefined : resolveMemoryStorePath(files.args, files.workspaceRoot, files.env);
  const shown = store !== undefined && existsSync(store) ? path.relative(files!.workspaceRoot, store) || store : undefined;
  return [
    `No remembered fact matches “${query}”, but ${one ? "a memory of an ingested document does" : `${documents.length} memories of ingested documents do`}. /forget erases remembered facts only, so nothing was erased.`,
    ...documents.slice(0, DOCUMENT_MEMORIES_SHOWN).map((record) => `  • ${record.id}  ${record.content.replace(/\s+/gu, " ").slice(0, 100)}`),
    ...(more > 0 ? [`  … and ${more} more (/recall ${query})`] : []),
    ...(shown !== undefined ? [`To erase one, with the original file: omega memory delete <id> --erase --store ${/\s/u.test(shown) ? JSON.stringify(shown) : shown}`] : [])
  ];
}

/** Restore records captured in {@link ForgetReport.snapshots} (for `/forget undo`). */
export async function restoreForgottenRecords(
  store: MemoryStore,
  snapshots: readonly MemoryRecord[],
  ctx: MemoryProjectScope
): Promise<ForgetRestoreReport> {
  const restored: Array<{ content: string; id: string }> = [];
  const failed: ForgetFailure[] = [];
  for (const record of snapshots) {
    try {
      const workspaceId = ownField(record, "workspaceId");
      const agentId = ownField(record, "agentId");
      const sessionId = ownField(record, "sessionId");
      const ownerId = ownField(record, "ownerId");
      const putResult = await store.put({
        scope: record.scope,
        workspaceId: workspaceId ?? ctx.projectId,
        ...(agentId !== undefined ? { agentId } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(ownerId !== undefined ? { ownerId } : {}),
        ...(record.kind !== undefined ? { kind: record.kind } : {}),
        content: record.content,
        tags: [...(record.tags ?? [])],
        importance: record.importance,
        ...(record.metadata !== undefined ? { metadata: record.metadata } : {})
      });
      restored.push({ content: putResult.content, id: putResult.id });
    } catch (error) {
      failed.push({ content: record.content, id: record.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { restored, failed };
}

/**
 * Erase the matching user-facts and report BOTH outcomes. A record whose delete threw, or whose receipt
 * says it was not deleted, is listed in `failed` so the caller can tell the operator it is still stored.
 *
 * With `shown`, the list the user said yes to, exactly those memories are erased: one that matches now but was not on the list,
 * or whose text is no longer what was shown, stays and is reported in `kept`.
 */
export async function forgetUserFactsReport(
  store: MemoryStore,
  query: string,
  ctx: MemoryProjectScope,
  shown?: readonly ShownMemory[]
): Promise<ForgetReport> {
  const needle = query.trim();
  if (needle.length === 0) return { erased: [], failed: [], snapshots: [] };
  const plan = await planForgetTargets(store, needle, ctx);
  const { targets, others } = shown === undefined ? { targets: plan.all, others: [] } : splitByShown(shown, plan.all, await store.list());
  const erased: ForgottenFact[] = [];
  const failed: ForgetFailure[] = [];
  const snapshots: MemoryRecord[] = [];
  for (const record of targets) {
    try {
      const receipt = await verifiablyDeleteMemory(unfilteredChatMemory(store), record.id, { reason: `user /forget: ${needle}` });
      if (receipt.deleted) {
        erased.push({ content: record.content, proofSha256: receipt.contentSha256 ?? "", verified: receipt.verified, ...(plan.derived.some(({ id }) => id === record.id) ? { derived: true as const } : {}) });
        snapshots.push(record);
      } else {
        failed.push({ content: record.content, id: record.id, reason: "the store did not delete the record" });
      }
    } catch (error) {
      failed.push({ content: record.content, id: record.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  // After the last delete, so a document kept as several memories goes with them.
  const files = await eraseForgottenFiles(snapshots, store, ctx.files);
  const kept = await stillStored(store, others);
  return {
    erased: erased.map((item, index) => {
      const { id } = snapshots[index]!;
      const mediaFiles = files.receipts.get(id);
      return { ...item, verified: item.verified && !files.kept.has(id), ...(mediaFiles !== undefined ? { mediaFiles } : {}) };
    }),
    failed,
    snapshots,
    ...(files.lines.length > 0 ? { fileLines: files.lines } : {}),
    ...(kept.length > 0 ? { kept: kept.map(({ id, content }) => ({ id, content })) } : {})
  };
}

/** `targets`: the shown memories that still read as shown. `others`: the shown ones that changed, and the matches that were not shown. */
function splitByShown(
  shown: readonly ShownMemory[],
  matching: readonly MemoryRecord[],
  stored: readonly MemoryRecord[]
): { readonly targets: readonly MemoryRecord[]; readonly others: readonly MemoryRecord[] } {
  const byId = new Map(stored.map((record) => [record.id, record]));
  const shownIds = new Set(shown.map(({ id }) => id));
  const targets: MemoryRecord[] = [];
  const changed: MemoryRecord[] = [];
  for (const { id, content } of shown) {
    const record = byId.get(id);
    if (record !== undefined) (record.content === content ? targets : changed).push(record);
  }
  return { targets, others: [...changed, ...matching.filter(({ id }) => !shownIds.has(id))] };
}

/** `records` without those that went with an erased one. A failed read leaves them in: the erase is done and must be reported. */
async function stillStored(store: MemoryStore, records: readonly MemoryRecord[]): Promise<readonly MemoryRecord[]> {
  if (records.length === 0) return [];
  try {
    const ids = new Set((await store.list()).map(({ id }) => id));
    return records.filter(({ id }) => ids.has(id));
  } catch {
    return records;
  }
}

/** Share of an erased fact's content terms a derived record must repeat to count as a paraphrase of it. */
export const FORGET_PARAPHRASE_TERM_OVERLAP = 0.75;
const FORGET_PARAPHRASE_MIN_TERMS = 3;

/**
 * does a derived record (a /dream or /evolve lesson, a consolidation) still carry an erased
 * fact's content? A model-written lesson rarely repeats the fact verbatim, so besides the verbatim text
 * this also counts a distinctive identifier from the fact (a token with a digit, such as `ZK-4127` or
 * `5439`) or a paraphrase that repeats most of the fact's content terms. Callers additionally require
 * the record to match the `/forget` query, so a lesson that merely shares a topic word survives.
 */
export function derivedRecordCarriesFact(record: Pick<MemoryRecord, "content">, fact: Pick<MemoryRecord, "content">): boolean {
  const factText = fact.content.trim().toLowerCase();
  if (factText.length === 0) return false;
  const haystack = record.content.toLowerCase();
  if (factText.length >= 6 && haystack.includes(factText)) return true;
  const recordTokens = new Set(identifierTokens(haystack));
  if (identifierTokens(factText).some((token) => /\d/u.test(token) && token.length >= 3 && recordTokens.has(token))) {
    return true;
  }
  const factTerms = [...new Set(contentTerms(factText))];
  if (factTerms.length < FORGET_PARAPHRASE_MIN_TERMS) return false;
  const recordTerms = new Set(contentTerms(haystack));
  const shared = factTerms.filter((term) => recordTerms.has(term)).length;
  return shared >= FORGET_PARAPHRASE_MIN_TERMS && shared / factTerms.length >= FORGET_PARAPHRASE_TERM_OVERLAP;
}

/** Whole identifier-like tokens, keeping inner `-`, `_`, `.`, `:` and `/` (`zk-4127`, `v1.2`, `port:5439`) plus their parts. */
function identifierTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const compound of text.match(/[a-z0-9]+(?:[-_.:/][a-z0-9]+)*/gu) ?? []) {
    tokens.push(compound);
    const parts = compound.split(/[-_.:/]/u);
    if (parts.length > 1) tokens.push(...parts);
  }
  return tokens;
}

function contentTerms(text: string): string[] {
  return (text.match(/[a-z0-9]+/gu) ?? []).filter((term) => term.length >= 3 && !RECALL_STOPWORDS.has(term));
}

export function recordReferencesAnyId(record: MemoryRecord, ids: ReadonlySet<string>): boolean {
  if (ids.size === 0 || record.metadata === undefined || record.metadata === null) return false;
  const serialized = JSON.stringify(record.metadata);
  for (const id of ids) {
    if (serialized.includes(id)) return true;
  }
  return false;
}

/** Compatibility shape for callers that only render what WAS erased (the frozen TUI). Use {@link forgetUserFactsReport} to see failures. */
export async function forgetVerifiedUserFacts(
  store: MemoryStore,
  query: string,
  ctx: MemoryProjectScope
): Promise<readonly ForgottenFact[]> {
  return (await forgetUserFactsReport(store, query, ctx)).erased;
}

export async function findForgetTargets(
  store: MemoryStore,
  query: string,
  ctx: MemoryProjectScope
): Promise<readonly MemoryRecord[]> {
  const needle = query.trim();
  if (needle.length === 0) return [];
  // `/recall` shows what holds half of the words; an erase takes only what holds them all, so `/forget`
  // never erases facts about something else, nor ones `store.search` returned solely on recency or importance.
  if (typeof store.search === "function") {
    try {
      const hits = await store.search({
        text: needle,
        ...userScopedQuery(["workspace"], ctx),
        workspaceId: ctx.projectId,
        retrieval: { strategy: "off" }
      });
      const matched = hits
        .map((hit) => hit.record)
        .filter((record) => isUserFactRecord(record) && recordBelongsToProject(record, ctx) && !hasOtherOwner(record, ownField(ctx, "userId")) && recordMatchesForgetQuery(record, needle))
        .slice(0, FORGET_MAX_MATCHES);
      if (matched.length > 0) {
        return matched;
      }
    } catch {
      // Fall through to a scoped list scan so /forget never silently no-ops.
    }
  }
  return (await listProjectMemoryRecords(store, ctx))
    .filter((record) => isUserFactRecord(record) && !hasOtherOwner(record, ownField(ctx, "userId")) && recordMatchesForgetQuery(record, needle))
    .slice(0, FORGET_MAX_MATCHES);
}

export const RECALL_STOPWORDS: ReadonlySet<string> = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "what", "when", "where",
  "which", "into", "your", "about", "is", "are", "was", "were", "be", "to", "of", "in",
  "on", "at", "by", "an", "my", "our", "it", "as"
]);

/** SC-008 — require genuine lexical overlap so recency/importance-scored session rows never surface as false `/recall` matches. */
export function recordMatchesRecallQuery(record: MemoryRecord, query: string): boolean {
  const lowerNeedle = query.trim().normalize("NFC").toLowerCase();
  if (lowerNeedle.length === 0) return false;
  const tagText = Array.isArray(record.tags) ? record.tags.join(" ") : "";
  const haystack = `${record.content} ${tagText}`.normalize("NFC").toLowerCase();
  if (haystack.includes(lowerNeedle)) {
    return true;
  }
  const rawTerms = wordsOf(lowerNeedle);
  const terms = rawTerms.filter((term) => term.length >= 2 && !RECALL_STOPWORDS.has(term));
  const effective = terms.length > 0 ? terms : rawTerms;
  if (effective.length === 0) {
    return false;
  }
  const matched = effective.filter((term) => haystack.includes(term)).length;
  if (effective.length <= 2) {
    return matched === effective.length;
  }
  return matched >= Math.ceil(effective.length * 0.5);
}

/** Scripts written without spaces: a word there stands inside a longer run, so it has no edge to look for. */
const UNSPACED = "[\\p{scx=Han}\\p{scx=Hira}\\p{scx=Kana}\\p{scx=Thai}\\p{scx=Laoo}\\p{scx=Khmr}\\p{scx=Mymr}]";
const SPACED_CHARACTER = `(?!${UNSPACED})[\\p{L}\\p{M}\\p{N}]`;

/**
 * Whether an erase request means this record: it holds the query as one piece, or every word of it as a whole word, in any
 * order. An English word also counts with a plural ending. Only the small English words of {@link RECALL_STOPWORDS}, "a", "I"
 * and the "s" of "user's" may be missing: those of other languages are not known, so they must be there like any word.
 */
export function recordMatchesForgetQuery(record: Pick<MemoryRecord, "content"> & { readonly tags?: readonly string[] }, query: string): boolean {
  const piece = query.trim().normalize("NFC");
  if (piece.length === 0) return false;
  const haystack = `${record.content} ${Array.isArray(record.tags) ? record.tags.join(" ") : ""}`.normalize("NFC").toLowerCase();
  if (haystack.includes(piece.toLowerCase())) return true;
  const words = (piece.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [])
    .filter((word) => !["a", "i", "I", "s"].includes(word))
    .map((word) => word.toLowerCase())
    .filter((word) => !RECALL_STOPWORDS.has(word));
  const unspaced = (character: string | undefined): boolean => new RegExp(UNSPACED, "u").test(character ?? "");
  return words.length > 0 && words.every((word) => new RegExp(
    (unspaced([...word][0]) ? "" : `(?<!${SPACED_CHARACTER})`) + word + (/^[a-z]{3,}$/u.test(word) ? "(?:e?s)?" : "")
      + (unspaced([...word].at(-1)) ? "" : `(?!${SPACED_CHARACTER})`), "u"
  ).test(haystack));
}

export async function searchProjectMemoryRecords(
  store: MemoryStore,
  query: string,
  ctx: MemoryProjectScope
): Promise<MemoryRecord[]> {
  const needle = query.trim();
  if (needle.length === 0) return [];
  if (typeof store.search === "function") {
    try {
      const hits = await store.search({
        text: needle,
        ...userScopedQuery(["workspace", "session"], ctx),
        workspaceId: ctx.projectId,
        agentId: ctx.agentId,
        sessionId: ctx.sessionId,
        limit: MEMORY_SEARCH_LIMIT
      });
      const scoped = hits
        .map((hit) => hit.record)
        .filter((record) => recordBelongsToProject(record, ctx) && recordMatchesRecallQuery(record, needle));
      if (scoped.length > 0) {
        return scoped.slice(0, MEMORY_SEARCH_LIMIT);
      }
    } catch {
      // Fall through to a list scan so a search-blind store still answers.
    }
  }
  return (await listProjectMemoryRecords(store, ctx))
    .filter((record) => recordMatchesRecallQuery(record, needle))
    .slice(0, MEMORY_SEARCH_LIMIT);
}

export const MEMORY_BOARD_PREVIEW_MAX_CHARS = 120;
const MEMORY_FACT_PREVIEW_MAX_CHARS = 180;

export function formatTuiMemoryBoard(
  records: readonly MemoryRecord[],
  options: { readonly jsonRequested?: boolean; readonly livingMemory?: LivingMemoryTelemetry } = {}
): string {
  const facts = records.filter(isUserFactRecord);
  const rest = records.filter((record) => !isUserFactRecord(record));
  const lines: string[] = [`◇ project memory (${records.length})`];
  if (facts.length === 0) {
    lines.push("saved facts: none yet. /remember <fact> stores one.");
  } else {
    lines.push(`saved facts (${facts.length}):`);
    for (const fact of facts) {
      lines.push(`  • ${oneLine(fact.content, MEMORY_FACT_PREVIEW_MAX_CHARS)}`);
    }
  }
  if (rest.length > 0) {
    lines.push(`also in this project (${rest.length}):`);
    for (const record of rest) {
      lines.push(`  • ${memoryInspectKind(record)} — ${oneLine(record.content, MEMORY_BOARD_PREVIEW_MAX_CHARS)}`);
    }
  } else if (facts.length === 0) {
    lines.push("nothing else stored for this project yet.");
  }
  if (options.livingMemory !== undefined) {
    lines.push(formatLivingMemoryStatusLine(options.livingMemory));
  }
  lines.push("/memory search <q>  ·  /forget <what>  ·  /learned");
  if (options.jsonRequested === true) {
    lines.push(TUI_MEMORY_JSON_UNSUPPORTED);
  }
  return lines.join("\n");
}

export function formatTuiMemorySearch(
  query: string,
  records: readonly MemoryRecord[],
  options: { readonly jsonRequested?: boolean } = {}
): string {
  if (records.length === 0) {
    const empty = `◇ no memory matched "${query}". /memory lists everything in this project.`;
    return options.jsonRequested === true ? `${empty}\n${TUI_MEMORY_JSON_UNSUPPORTED}` : empty;
  }
  const lines = [`◇ ${records.length} match${records.length === 1 ? "" : "es"} for "${query}":`];
  for (const record of records) {
    lines.push(`  • ${memoryInspectKind(record)} — ${oneLine(record.content, MEMORY_BOARD_PREVIEW_MAX_CHARS)}`);
  }
  lines.push("/memory lists the full project table.");
  if (options.jsonRequested === true) {
    lines.push(TUI_MEMORY_JSON_UNSUPPORTED);
  }
  return lines.join("\n");
}

function oneLine(text: string, maxChars = MEMORY_BOARD_PREVIEW_MAX_CHARS): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  if (clean.length <= maxChars) return clean;
  const slice = textStart(clean, Math.max(1, maxChars - 1));
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxChars * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

/** a session record admits only the same owner, no owner counting as equal (memory.ts:12976-12979). */
function ownerMatches(record: MemoryRecord, ctx: MemoryProjectScope): boolean {
  return (record.ownerId ?? undefined) === (ctx.userId ?? undefined);
}

/** query scopes plus "user" and the owner when the chat names a user; absent: the scopes as given. */
export function userScopedQuery<S extends string>(
  scopes: readonly S[],
  ctx: { readonly userId?: string }
): { scopes: (S | "user")[]; ownerId?: string } {
  return ctx.userId !== undefined ? { scopes: [...scopes, "user"], ownerId: ctx.userId } : { scopes: [...scopes] };
}

/** For a chat without `--user`: how many records of this project that match a `/forget` query name a user, so `/forget` leaves them. */
export async function countForgetMatchesOfNamedUsers(store: MemoryStore, query: string, ctx: Pick<MemoryProjectScope, "projectId" | "userId">): Promise<number> {
  const needle = query.trim();
  if (needle.length === 0) return 0;
  return countNamedUserRecords(store, ownField(ctx, "userId"), (record) => ownField(record, "workspaceId") === ctx.projectId && recordMatchesForgetQuery(record, needle));
}

/** The words of a text in any script, in lower case: runs of letters, marks and digits. */
function wordsOf(text: string): string[] {
  return text.normalize("NFC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

/**
 * Whether two texts say the same, letter by letter: only the case of the first letter, the spacing and one full stop at the end
 * may differ. Every other sign counts: "C#" is not "C++", and "is allergic" is not "is not allergic".
 */
export function isSameText(left: string, right: string): boolean {
  const plain = (text: string): string =>
    text.normalize("NFC").replace(/\s+/gu, " ").trim().replace(/ ?[.。।۔｡．]$/u, "").replace(/^\p{L}/u, (letter) => letter.toLowerCase());
  return plain(left) === plain(right);
}
import { textStart } from "../society/text-start.js";
