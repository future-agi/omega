/**
 * Shared memory verbs for TUI live-controller and line-mode transparency.
 * One list / remember / forget / search contract so the two surfaces cannot drift.
 * Does not rewrite the core memory store.
 */
import type { MemoryRecord, MemoryStore } from "@omega/core";
import { checkMemoryDurability, maskedMemoryWrite, verifiablyDeleteMemory } from "@omega/core";
import { formatLivingMemoryStatusLine, type LivingMemoryTelemetry } from "./living-memory-bridge.js";

export const MEMORY_USER_FACT_TAG = "user-fact";
export const FORGET_MAX_MATCHES = 5;
export const MEMORY_SEARCH_LIMIT = 8;

export const TUI_MEMORY_JSON_UNSUPPORTED =
  "TUI does not print JSON receipts for /memory — use line-mode `omega chat --json`.";

export interface MemoryProjectScope {
  readonly projectId: string;
  readonly sessionId: string;
  readonly agentId: string;
  /** OME-1160 — the chat's `--user`; facts go to scope "user" with this owner. Absent: no user. */
  readonly userId?: string;
}

export type MemoryInspectKind = "fact" | "convention" | "session" | "other";

export interface MemoryInspectRow {
  readonly id: string;
  readonly content: string;
  readonly kind: MemoryInspectKind;
}

export function isUserFactRecord(record: MemoryRecord): boolean {
  return record.tags.includes(MEMORY_USER_FACT_TAG);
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
      return record.workspaceId !== undefined && record.workspaceId === ctx.projectId;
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
  readonly failure?: "empty" | "rejected" | "not-durable";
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
  } catch {
    return { ok: false, content, failure: "rejected" };
  }
}

export interface ForgetFailure {
  readonly content: string;
  readonly id: string;
  /** Why the fact is still stored: the store threw, or answered that it did not delete the record. */
  readonly reason: string;
}

export interface ForgetReport {
  readonly erased: readonly { readonly content: string; readonly proofSha256: string; readonly verified: boolean }[];
  /** Facts the operator asked to forget that are STILL in the store. Never silently dropped. */
  readonly failed: readonly ForgetFailure[];
}

/**
 * Erase the matching user-facts and report BOTH outcomes. A record whose delete threw, or whose receipt
 * says it was not deleted, is listed in `failed` so the caller can tell the operator it is still stored.
 */
export async function forgetUserFactsReport(
  store: MemoryStore,
  query: string,
  ctx: MemoryProjectScope
): Promise<ForgetReport> {
  const needle = query.trim();
  if (needle.length === 0) return { erased: [], failed: [] };
  const directTargets = await findForgetTargets(store, needle, ctx);
  const directIds = new Set(directTargets.map((record) => record.id));
  // Also locate derived records (consolidated lessons / conventions / procedural summaries created
  // by `/dream` or `/evolve`) that reference an erased fact's id or retain the forgotten content,
  // so forgotten text cannot survive in derived records and get recalled by the model.
  const allScoped = await listProjectMemoryRecords(store, ctx);
  const derivedTargets = allScoped.filter((record) => {
    if (directIds.has(record.id) || isUserFactRecord(record)) return false;
    if (recordReferencesAnyId(record, directIds)) return true;
    if (recordMatchesRecallQuery(record, needle)) return true;
    return directTargets.some((erasedFact) => {
      const factText = erasedFact.content.trim();
      return factText.length >= 6 && (
        record.content.toLowerCase().includes(factText.toLowerCase()) ||
        recordMatchesRecallQuery(record, factText)
      );
    });
  });
  const targets = [...directTargets, ...derivedTargets];
  const erased: Array<{ content: string; proofSha256: string; verified: boolean }> = [];
  const failed: ForgetFailure[] = [];
  for (const record of targets) {
    try {
      const receipt = await verifiablyDeleteMemory(store, record.id, { reason: `user /forget: ${needle}` });
      if (receipt.deleted) {
        erased.push({ content: record.content, proofSha256: receipt.contentSha256 ?? "", verified: receipt.verified });
      } else {
        failed.push({ content: record.content, id: record.id, reason: "the store did not delete the record" });
      }
    } catch (error) {
      failed.push({ content: record.content, id: record.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { erased, failed };
}

function recordReferencesAnyId(record: MemoryRecord, ids: ReadonlySet<string>): boolean {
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
): Promise<readonly { readonly content: string; readonly proofSha256: string; readonly verified: boolean }[]> {
  return (await forgetUserFactsReport(store, query, ctx)).erased;
}

export async function findForgetTargets(
  store: MemoryStore,
  query: string,
  ctx: MemoryProjectScope
): Promise<readonly MemoryRecord[]> {
  const needle = query.trim();
  if (needle.length === 0) return [];
  // Use the exact same lexical matcher as `/recall` (`recordMatchesRecallQuery`) so `/forget`
  // never erases unrelated facts that `store.search` returned solely on recency or importance.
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
        .filter((record) => isUserFactRecord(record) && recordBelongsToProject(record, ctx) && recordMatchesRecallQuery(record, needle))
        .slice(0, FORGET_MAX_MATCHES);
      if (matched.length > 0) {
        return matched;
      }
    } catch {
      // Fall through to a scoped list scan so /forget never silently no-ops.
    }
  }
  return (await listProjectMemoryRecords(store, ctx))
    .filter((record) => isUserFactRecord(record) && recordMatchesRecallQuery(record, needle))
    .slice(0, FORGET_MAX_MATCHES);
}

const RECALL_STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "what", "when", "where",
  "which", "into", "your", "about", "is", "are", "was", "were", "be", "to", "of", "in",
  "on", "at", "by", "an", "my", "our", "it", "as"
]);

/** SC-008 — require genuine lexical overlap so recency/importance-scored session rows never surface as false `/recall` matches. */
function recordMatchesRecallQuery(record: MemoryRecord, query: string): boolean {
  const lowerNeedle = query.trim().toLowerCase();
  if (lowerNeedle.length === 0) return false;
  const tagText = Array.isArray(record.tags) ? record.tags.join(" ") : "";
  const haystack = `${record.content} ${tagText}`.toLowerCase();
  if (haystack.includes(lowerNeedle)) {
    return true;
  }
  const rawTerms = lowerNeedle.match(/[a-z0-9]+/gu) ?? [];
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
  const lines: string[] = [`💭 project memory (${records.length})`];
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
    const empty = `💭 no memory matched "${query}". /memory lists everything in this project.`;
    return options.jsonRequested === true ? `${empty}\n${TUI_MEMORY_JSON_UNSUPPORTED}` : empty;
  }
  const lines = [`💭 ${records.length} match${records.length === 1 ? "" : "es"} for "${query}":`];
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
  const slice = clean.slice(0, Math.max(1, maxChars - 1));
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxChars * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

/** OME-1160 — a session record admits only the same owner, no owner counting as equal (memory.ts:12976-12979). */
function ownerMatches(record: MemoryRecord, ctx: MemoryProjectScope): boolean {
  return (record.ownerId ?? undefined) === (ctx.userId ?? undefined);
}

/** OME-1160 — query scopes plus "user" and the owner when the chat names a user; absent: the scopes as given. */
export function userScopedQuery<S extends string>(
  scopes: readonly S[],
  ctx: { readonly userId?: string }
): { scopes: (S | "user")[]; ownerId?: string } {
  return ctx.userId !== undefined ? { scopes: [...scopes, "user"], ownerId: ctx.userId } : { scopes: [...scopes] };
}
