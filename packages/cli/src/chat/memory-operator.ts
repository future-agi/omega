/**
 * Shared memory verbs for TUI live-controller and line-mode transparency.
 * One list / remember / forget / search contract so the two surfaces cannot drift.
 * Does not rewrite the core memory store.
 */
import type { MemoryRecord, MemoryStore } from "@omega/core";
import { checkMemoryDurability, maskedMemoryWrite, verifiablyDeleteMemory } from "@omega/core";
import { extractActionEpisodeFromRecord } from "@omega/memory";
import { backupCopiesLeft } from "../memory-backup-copies.js"; import { isDreamSummary, summariesMadeOf } from "../dream-summaries.js";
import { formatLivingMemoryStatusLine, LIVING_MEMORY_EPISODE_TAG, type LivingMemoryTelemetry } from "./living-memory-bridge.js";
import { ownField } from "../own-fields.js"; import { eraseFacts, forgetForTeams, summariesGone, takeOutOfMessages, type ErasedRecords } from "./erase-records.js"; import type { SocietyBrain } from "../society/brain.js"; import type { NamesTurn } from "./deleted-chat-turns.js"; import type { PlacesOfTurns } from "./past-turns-erasure.js"; import type { ErasedMediaFile, MediaUseStore } from "../memory-erase-media.js"; import { FORGET_MAX_MATCHES, hasAskedWords, longestFirst, namedFacts, namesFact, stayLines, type NamedFacts } from "./named-facts.js"; import { erasedTurnsWords, eraseTurns, giveTurnsAgain, pastTurnsBackWords, pastTurnsWords, placesBeside, turnsLeftWords, turnsToErase } from "./forgotten-turns.js"; import { hasFact, onlyRecalled, recalledFactsIn, sameWords } from "./recalled-facts.js"; import { chatUserMayUse, countNamedUserRecords, everyRecord, isMarkedInsideOmega, notUsedBecause, putFactsBeside, unfilteredChatMemory } from "./chat-user-memory.js"; import { everyPlaybookMadeOf, hasItsTasks, isNamelessPlaybook, playbooksMadeOf } from "../playbooks-of-users.js"; import { memoryFileProblem } from "../memory-file-problem.js"; import { requireWritableMemory } from "../project-memory-store.js";

export const MEMORY_USER_FACT_TAG = "user-fact";
export { FORGET_MAX_MATCHES } from "./named-facts.js";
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
}

export type MemoryInspectKind = "fact" | "convention" | "session" | "other";

export interface MemoryInspectRow {
  readonly id: string;
  readonly content: string;
  readonly kind: MemoryInspectKind;
}

export function isUserFactRecord(record: MemoryRecord): boolean {
  return record.tags.includes(MEMORY_USER_FACT_TAG) || record.metadata?.source === MEMORY_USER_FACT_TAG;
}

export function isLearnedConvention(record: MemoryRecord): boolean {
  return record.tags.includes("convention") || record.metadata?.learned === true;
}

/**
 * What the person had saved, and a `/forget` can name: a fact, or what the line chat learned from "remember that ...", "always ..." or `/learn`
 * (learning-workflow.ts), which it recalls for every question just the same.
 */
export function savedOnPurpose(record: MemoryRecord): boolean {
  return isUserFactRecord(record) || isLearnedConvention(record);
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
    case "user": {
      const ws = record.workspaceId;
      return ctx.userId !== undefined && record.ownerId === ctx.userId && (ws === undefined || ws === ctx.projectId || ownField(record.metadata ?? {}, "crossProjectUser") === true);
    }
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
  /** What the person reads when it was kept as a rule, or not kept (remember-said.ts). */
  readonly line?: string;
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
    const scope = ctx.userId !== undefined ? "user" : "workspace";
    const ownUserId = ownField(ctx, "userId");
    const existing = typeof store.list === "function" ? await store.list(scope).catch(() => [] as MemoryRecord[]) : [];
    const autoSupersedes = findAutoSupersededFactIds(existing, content, {
      scope,
      workspaceId: ctx.projectId,
      ...(ownUserId !== undefined ? { ownerId: ownUserId } : {}),
      agentId: ctx.agentId,
      allowSupersedeExplicit: via !== "implicit-turn",
    });
    const stored = await store.put({
      scope,
      ...(ctx.userId !== undefined ? { ownerId: ctx.userId } : {}),
      agentId: ctx.agentId,
      workspaceId: ctx.projectId,
      content,
      tags: [MEMORY_USER_FACT_TAG, "conversation"],
      importance: 0.9,
      metadata: {
        sessionId: ctx.sessionId,
        via,
        ...(autoSupersedes.length > 0 ? { [MEMORY_SUPERSEDES_METADATA_KEY]: autoSupersedes } : {}),
      }
    });
    if (autoSupersedes.length > 0) {
      const olderTexts = existing.filter((r) => autoSupersedes.includes(r.id)).map((r) => r.content);
      if (olderTexts.length > 0) await suppressSupersededFactArtifacts(store, olderTexts);
    }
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
  /** No fact has all the words: `direct` are the closest ones, and they go only when the person says so. */
  readonly isClose?: true;
  readonly direct: readonly MemoryRecord[];
  readonly derived: readonly MemoryRecord[];
  readonly all: readonly MemoryRecord[];
}

export interface ForgetReport {
  readonly erased: readonly { readonly content: string; readonly proofSha256: string; readonly verified: boolean; /** It is gone, and another saved fact, which stays, has its words: `verified` cannot be said of them. */ readonly isInOthers?: true }[];
  /** Facts the operator asked to forget that are STILL in the store. Never silently dropped. */
  readonly failed: readonly ForgetFailure[];
  /** Full erased records captured immediately before deletion so `/forget undo` can restore them; without the summaries of dreams (dream-summaries.ts). */
  readonly snapshots?: readonly MemoryRecord[];
  /** One line per copy from before an upgrade that still holds a forgotten fact. */
  readonly fileLines?: readonly string[];
  /** What is still stored with the words of a forgotten fact, or was not looked into: one line for each. When it is something the erase was to take, the fact is not `verified`. */
  readonly leftLines?: readonly string[];
  /** How many summaries that dreams had made went with the facts (present when > 0). */
  readonly summariesErased?: number;
  /** Nothing was erased, because no fact has all the words. So many come close. */
  readonly closest?: number;
}

export interface ForgetRestoreReport {
  readonly restored: readonly { readonly content: string; readonly id: string }[];
  readonly failed: readonly ForgetFailure[];
}

/**
 * Preview the exact records `/forget <query>` will erase without deleting anything.
 * Direct targets are the facts with every asked word, or else the closest ones (named-facts.ts); derived records are included only when
 * at least one direct user-fact matched, the derived record references an erased fact id or carries
 * the fact's content (see {@link derivedRecordCarriesFact}), AND it matches the query under the same
 * recall matcher so `/forget` never deletes records `/recall` would not surface. A playbook that names no user and is made of one of
 * these records goes with them. Another user's task can hide it from this chat: then the preview has {@link FORGET_PLAYBOOK_WORDS} for it.
 */
export async function planForgetTargets(
  store: MemoryStore,
  query: string,
  ctx: MemoryProjectScope
): Promise<ForgetTargetPlan> {
  const { taken, closest } = await namedFactsIn(store, query, ctx);
  const planned = await planFor(store, query, ctx, taken);
  // What an earlier erase had left of a fact that is gone comes before facts that are only close.
  return planned.all.length > 0 || closest.length === 0 ? planned : { ...(await planFor(store, query, ctx, closest.slice(0, FORGET_MAX_MATCHES))), isClose: true };
}

/** What goes with `facts`. */
async function planFor(store: MemoryStore, query: string, ctx: MemoryProjectScope, facts: readonly MemoryRecord[]): Promise<ForgetTargetPlan> {
  const found = await findForgetRecords(store, query, ctx, { ids: new Set(facts.map(({ id }) => id)) }), { direct } = found;
  const turns = await turnsToErase(store, turnsOfFacts([...direct.map(({ content }) => content), ...found.erasedBefore], query, await heldBeside(store, direct)));
  if (found.all.length + turns.goes + turns.stays === 0) return { direct, derived: [], all: [] };
  const readable = await idsIn(store);
  const messages = found.messages.filter((record) => mayTellOf(record, readable, ctx)), derived = [...found.derived, ...inShort(found.said, saidWords), ...inShort(messages, messagesWords)], all = [...direct, ...derived];
  const playbooks = playbooksMadeOf(await unfilteredChatMemory(store).list(), [...direct, ...found.derived, ...found.said]).map((record) => (readable.has(record.id) ? record : { ...record, content: FORGET_PLAYBOOK_WORDS }));
  const requests = [...(turns.goes === 0 ? [] : [turnsRecord(erasedTurnsWords(turns.goes), [])]), ...(turns.stays === 0 ? [] : [turnsRecord(pastTurnsWords(turns.stays), [])])];
  return { direct, derived: [...derived, ...playbooks, ...requests], all: [...all, ...playbooks, ...requests] };
}

/** In the place of a record's id, for the turns before (forgotten-turns.ts). */
const PAST_TURNS = "past-turns";

/** Those turns among the records of a preview and of an undo: what one `/forget` did is taken back together. */
export function turnsRecord(content: string, ids: readonly string[]): MemoryRecord {
  const now = new Date().toISOString();
  return { id: PAST_TURNS, scope: "workspace", content, tags: [], importance: 0, metadata: { turns: [...ids] }, createdAt: now, updatedAt: now };
}

/** What a chat still remembers when `facts` are erased. */
async function heldBeside(store: MemoryStore, facts: readonly MemoryRecord[]): Promise<readonly MemoryRecord[]> {
  return (await store.list()).filter((record) => savedOnPurpose(record) && !facts.some(({ id }) => id === record.id));
}

/**
 * Names the turns that have one of `facts` in their words, as they are or put differently: a person asks to remember something in
 * other words than those that are saved. And the ones in which something was saved that `query` names and no memory holds any more.
 */
export function turnsOfFacts(facts: readonly string[], query: string | undefined, held: readonly MemoryRecord[], tools: readonly string[] = ["remember"]): NamesTurn {
  return ({ goal, lessons, toolsUsed }) =>
    [goal, ...lessons].some((text) => facts.some((fact) => hasFact(text, fact) || (carriesFact(text, fact) && sharesTwoTerms(text, fact)))) ||
    (query !== undefined && toolsUsed.some((tool) => tools.includes(tool)) && hasAskedWords(goal, query) && !held.some(({ content }) => carriesFact(goal, content)));
}

/** A note of an earlier task (living-memory-bridge.ts), without the words that Omega puts around the request. */
const TASK_NOTE = /^Task \[[^\]]*\]: (.*?)(?: \| files=.*?)?(?: \| tools=([^|\s]*))?(?: \| lesson: (.*))?$/su;

/** The turn that a record tells of: a note of a task, what the line chat keeps of what was done in it, or its request, which every chat of the project is given. */
function turnToldBy(record: MemoryRecord): Parameters<NamesTurn>[0] | undefined {
  const episode = extractActionEpisodeFromRecord(record);
  if (episode !== undefined) return { goal: episode.goal, lessons: [episode.resolution ?? "", ...episode.errors.map(({ message }) => message)], toolsUsed: episode.actions.map(({ tool }) => tool) };
  if (record.metadata !== undefined && ownField(record.metadata, "checkpointSource") !== undefined) return { goal: record.content, lessons: [], toolsUsed: [] }; // turn-checkpoint.ts
  if (!record.tags.includes(LIVING_MEMORY_EPISODE_TAG)) return undefined;
  const [, goal = record.content, tools = "", lesson] = TASK_NOTE.exec(record.content) ?? [];
  return { goal, lessons: lesson === undefined ? [] : [lesson], toolsUsed: tools.split(",") };
}

/**
 * What memory keeps of earlier tasks with one of `facts` in their request, by the same rule, and the playbooks made of them. A note
 * of a request to forget something has the words of it, too. Of `records`, which this person may read.
 */
export function notesOfFacts(records: readonly MemoryRecord[], facts: readonly MemoryRecord[], query: string | undefined, ctx: Pick<MemoryProjectScope, "projectId">): MemoryRecord[] {
  const isErased = new Set(facts.map(({ id }) => id)), held = records.filter((record) => savedOnPurpose(record) && !isErased.has(record.id));
  const isIts = turnsOfFacts(facts.map(({ content }) => content), query, held, ["remember", "forget"]);
  const notes = records.filter((record) => {
    const told = ofProject(record, ctx) ? turnToldBy(record) : undefined;
    return told !== undefined && isIts(told);
  });
  return [...everyPlaybookMadeOf(records, notes), ...notes];
}

/** A number alone says little: "sort the 3rd column" is not about the rent that is due on the 3rd. */
function sharesTwoTerms(text: string, fact: string): boolean {
  const terms = new Set(contentTerms(text.toLowerCase()));
  return new Set(contentTerms(fact.toLowerCase()).filter((term) => terms.has(term))).size >= 2;
}

/** What a person reads of such a playbook, before and after: it can also hold the words of another user. */
export const FORGET_PLAYBOOK_WORDS = "a playbook that Omega made of a forgotten task (its words are not shown: they can be another person's)";

const PLAYBOOK_NOT_PUT_BACK = "a task it was made of is not stored any more; Omega can make it again from the tasks that are";

/** How long one /forget takes at most. The next one goes on where it stopped. */
const FORGET_TIME_MS = 20_000;
/** From this many messages on, the person is told that it takes a while. */
const MANY_MESSAGES = 40;

/** What the full screen says when no memory of a /forget could be erased; the reasons stand before it. */
export const NOTHING_ERASED = "nothing was forgotten";

const messagesOf = (count: number): string => `${count} message${count === 1 ? "" : "s"}`;
/** What a person reads of the messages in which somebody wrote the fact. */
const saidWords = (count: number): string => `what memory kept of ${messagesOf(count)} that ${count === 1 ? "says" : "say"} it too (the message${count === 1 ? " stays in its chat" : "s stay in their chats"})`;
/** What a person reads of the messages that memory kept together with the fact. Another person's can be among them. */
export const messagesWords = (count: number): string => `its copy in what memory kept of ${messagesOf(count)} (the own words of the message${count === 1 ? " stay" : "s stay"})`;

/** One line for all of `records`: a fact can be in hundreds of messages. */
function inShort(records: readonly MemoryRecord[], words: (count: number) => string): readonly MemoryRecord[] {
  const [first] = records;
  return first === undefined ? [] : [{ ...first, content: words(records.length) }];
}

/** A chat with `--user` is told nothing about the chats of other users, not even that one had the fact. */
function mayTellOf(record: MemoryRecord, readable: ReadonlySet<string>, ctx: MemoryProjectScope): boolean {
  return ownField(ctx, "userId") === undefined || readable.has(record.id);
}

/** What the chat may read, by id. */
async function idsIn(store: MemoryStore): Promise<ReadonlySet<string>> {
  return new Set((await store.list()).map(({ id }) => id));
}

interface ForgetRecords extends ForgetTargetPlan {
  /** The messages of this person, in whichever chat, that say a fact in `direct` in their own words. */
  readonly said: readonly MemoryRecord[];
  /** The messages, in whichever chat, that have such a fact only because it had been recalled for them. */
  readonly messages: readonly MemoryRecord[];
  /** The facts in these messages that the query names and no memory holds any more. */
  readonly erasedBefore: readonly string[];
}

/** Which facts a `/forget` takes: without a word about it those that the words name. */
interface WhichFacts {
  /** Only the fact with exactly these words, and no other one that has them too. */
  readonly isWhole?: boolean | undefined;
  /** Only these: what the person was shown, or marked. */
  readonly ids?: ReadonlySet<string> | undefined;
  /** What the person saw in the list and left there: they mean to keep it, and need no word on it. */
  readonly kept?: ReadonlySet<string> | undefined;
}

/** The facts with these ids, in the order of the ids: the closest first. */
function inOrderOf(ids: ReadonlySet<string>, facts: readonly MemoryRecord[]): readonly MemoryRecord[] {
  const byId = new Map(facts.map((fact) => [fact.id, fact] as const));
  return [...ids].flatMap((id) => byId.get(id) ?? []);
}

/** The records that the query finds among those the chat may read, and every copy of the facts among them. */
async function findForgetRecords(
  store: MemoryStore,
  query: string,
  ctx: MemoryProjectScope,
  { isWhole = false, ids }: WhichFacts = {}
): Promise<ForgetRecords> {
  const needle = query.trim();
  if (needle.length === 0) return { direct: [], derived: [], said: [], messages: [], erasedBefore: [], all: [] };
  // The list of `/memory` names it, so it is looked up in what that list is made of: a search gives only the best few.
  const direct = isWhole
    ? (await listProjectMemoryRecords(store, ctx)).filter((record) => isUserFactRecord(record) && record.content.trim() === needle)
    : ids !== undefined
      ? inOrderOf(ids, await savedFacts(store, ctx))
      : await findForgetTargets(store, needle, ctx);
  const directIds = new Set(direct.map((record) => record.id));
  // A lesson says the fact in its own words, so half of an English query is enough for it; the small words of other languages are not known.
  const derivedMatches = /^[\x00-\x7f]*$/u.test(needle) ? recordMatchesRecallQuery : (record: MemoryRecord, words: string): boolean => hasAskedWords(record.content, words);
  const { said: alike, messages, erasedBefore } = copiesToForget(await everyRecord(store), direct, (fact) => namesFact(fact, needle), await idsIn(store), ctx), copyIds = new Set([...alike, ...messages].map(({ id }) => id));
  // A task, a playbook or a lesson is no message: the person reads each of them.
  const said = alike.filter(({ scope }) => scope === "session");
  const derived = [...alike.filter((record) => !said.includes(record)), ...
    (direct.length === 0
      ? []
      : (await listProjectMemoryRecords(store, ctx)).filter((record) => {
          if (directIds.has(record.id) || copyIds.has(record.id) || isUserFactRecord(record)) return false;
          if (recordReferencesAnyId(record, directIds)) return true;
          if (!derivedMatches(record, needle)) return false;
          return direct.some((erasedFact) => derivedRecordCarriesFact(record, erasedFact));
        }))];
  // `direct` can be empty here: a note of an earlier erase is left.
  const known = new Set([...direct, ...derived, ...alike, ...messages].map(({ id }) => id)), whole = await everyRecord(store), mayRead = await idsIn(store);
  derived.push(...notesOfFacts(whole.filter((record) => mayRead.has(record.id)), direct, needle, ctx).filter(({ id }) => !known.has(id)));
  // What dreams made of all that goes with it. The memory package takes them along; here the person sees each of them before.
  const going = new Set([...direct, ...derived, ...alike].map(({ id }) => id));
  derived.push(...summariesMadeOf(await listProjectMemoryRecords(store, ctx), going).filter(({ id }) => !known.has(id)));
  return { direct, derived, said, messages, erasedBefore, all: [...direct, ...derived, ...said, ...messages] };
}

/** Whether a record is of this project, or names none. A memory file can be shared by several (`--memory-store`). */
function ofProject(record: MemoryRecord, ctx: Pick<MemoryProjectScope, "projectId">): boolean {
  const project = ownField(record, "workspaceId");
  return project === undefined || project === ctx.projectId;
}

/**
 * What else an erase of `facts` takes from the records of the project, in whichever chat they were written. `said` are records that
 * have the words of one of `facts` themselves; another user's stay, what somebody wrote is theirs. `messages` have it only because
 * Omega had put it before them, another user's too. So have those with a fact that `names` says is meant and no memory holds any more:
 * it was erased when an erase did not reach the messages yet.
 */
export function copiesToForget(
  stored: readonly MemoryRecord[],
  facts: readonly MemoryRecord[],
  names: (fact: string) => boolean,
  readable: ReadonlySet<string>,
  ctx: Pick<MemoryProjectScope, "projectId">
): Pick<ForgetRecords, "said" | "messages" | "erasedBefore"> {
  const own = new Set(facts.map(({ id }) => id)), held = stored.filter(isUserFactRecord), said: MemoryRecord[] = [], messages: MemoryRecord[] = [], erasedBefore = new Set<string>();
  const factsErasedBefore = (record: MemoryRecord): readonly string[] => recalledFactsIn(record.content).filter((fact) =>
    names(fact) && !held.some(({ content }) => sameWords(content, fact)));
  for (const record of stored) {
    if (own.has(record.id) || isUserFactRecord(record) || !ofProject(record, ctx)) continue;
    const found = facts.filter((fact) => hasFact(record.content, fact.content) || (record.scope === "session" && sharesDistinctiveCanary(record.content, fact.content))), isMine = readable.has(record.id);
    if (isMine && found.some((fact) => !onlyRecalled(record.content, fact.content))) said.push(record);
    else {
      const before = isMine ? factsErasedBefore(record) : [];
      for (const fact of before) erasedBefore.add(fact);
      if (before.length > 0 || found.some((fact) => onlyRecalled(record.content, fact.content))) messages.push(record);
    }
  }
  return { said, messages, erasedBefore: [...erasedBefore] };
}

/**
 * Which of the erased `facts` are still in the memory file with their words, looked up in every chat of the project, and a line for
 * each reason; `notYet` are messages that the erase had no time for, `named` are records that the answer names itself. A chat with `--user` may not say what other users have, so there a fact of the whole project is never confirmed.
 */
export async function factsLeft(
  store: MemoryStore,
  facts: readonly MemoryRecord[],
  ctx: Pick<MemoryProjectScope, "projectId" | "userId">,
  notYet: readonly MemoryRecord[] = [],
  named: ReadonlySet<string> = new Set(),
  /** Only these facts were to go: another fact stays with its words, and the person sees it in the list. */
  isWhole = false
): Promise<{ readonly ids: ReadonlySet<string>; readonly lines: readonly string[] }> {
  const waiting = notYet.length === 0 ? [] : [`${messagesOf(notYet.length)} that memory kept still ${notYet.length === 1 ? "has" : "have"} it: there are too many for one time. Run the same /forget again, and it goes on.`];
  if (facts.length === 0) return { ids: new Set(), lines: waiting };
  let stored: readonly MemoryRecord[], readable: ReadonlySet<string>;
  try { stored = await everyRecord(store); readable = await idsIn(store); } catch (error) {
    return { ids: new Set(facts.map(({ id }) => id)), lines: [`Could not look again whether it is gone everywhere: ${error instanceof Error ? error.message : String(error)}. Run the same /forget again.`] };
  }
  const user = ownField(ctx, "userId"), ids = new Set<string>(), lines = [...waiting], told = new Set(notYet.map(({ id }) => id));
  let mine = 0;
  for (const record of stored) {
    const held = ofProject(record, ctx) && !(isWhole && isUserFactRecord(record)) ? facts.filter((fact) => fact.id !== record.id && hasFact(record.content, fact.content)) : [];
    const isMine = readable.has(record.id);
    if (held.length === 0 || (!isMine && user !== undefined)) continue;
    if (isMine && !told.has(record.id) && !named.has(record.id)) mine += 1;
    for (const fact of held) ids.add(fact.id);
  }
  if (mine > 0) lines.push(`${mine} more ${mine === 1 ? "memory has" : "memories have"} the same words and ${mine === 1 ? "is" : "are"} still stored. Run the same /forget again, or look with /memory.`);
  const shared = user === undefined ? [] : facts.filter((fact) => ownField(fact, "ownerId") === undefined);
  for (const { id } of shared) ids.add(id);
  if (shared.length > 0) lines.push("Other people of this project may still have it: this chat cannot tell.");
  return { ids, lines };
}

/** Restore records captured in {@link ForgetReport.snapshots} (for `/forget undo`). */
export async function restoreForgottenRecords(
  store: MemoryStore,
  snapshots: readonly MemoryRecord[],
  ctx: MemoryProjectScope
): Promise<ForgetRestoreReport> {
  const restored: Array<{ content: string; id: string }> = [];
  const failed: ForgetFailure[] = [];
  // A playbook that names no user comes last, and only while every task it is made of is stored, another user's too: without them nothing
  // says whose words it has, and what somebody erased in the meantime would be back.
  const whole = unfilteredChatMemory(store);
  for (const { id, content, metadata } of snapshots.filter((one) => one.id === PAST_TURNS)) {
    try {
      await giveTurnsAgain(store, ownField(metadata ?? {}, "turns") as unknown as readonly string[]);
      restored.push({ content, id });
    } catch (error) {
      failed.push({ content, id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  const records = snapshots.filter((one) => one.id !== PAST_TURNS);
  for (const record of [...records.filter((one) => !isNamelessPlaybook(one)), ...records.filter(isNamelessPlaybook)]) {
    const nameless = isNamelessPlaybook(record);
    try {
      const back = await putFactsBeside(store)?.putBack(record.id); if (back !== undefined) { restored.push({ content: record.content, id: back.id }); continue; } /* where `omega memory put` had it */ if (nameless && !hasItsTasks(record, await whole.list())) throw new Error(PLAYBOOK_NOT_PUT_BACK);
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
      if (nameless && !hasItsTasks(record, await whole.list())) { // a task was erased while the playbook was put back
        await verifiablyDeleteMemory(whole, putResult.id, { reason: "/forget undo: a task of this playbook is gone" });
        throw new Error(PLAYBOOK_NOT_PUT_BACK);
      }
      restored.push({ content: nameless && !(await idsIn(store)).has(putResult.id) ? FORGET_PLAYBOOK_WORDS : putResult.content, id: putResult.id });
    } catch (error) {
      failed.push({ content: nameless ? FORGET_PLAYBOOK_WORDS : record.content, id: record.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { restored, failed };
}

/**
 * Erase the matching user-facts and report BOTH outcomes. A record whose delete threw, or whose receipt
 * says it was not deleted, is listed in `failed` so the caller can tell the operator it is still stored.
 */
export async function forgetUserFactsReport(
  store: MemoryStore,
  query: string,
  ctx: MemoryProjectScope,
  options: WhichFacts & { /** Gets a line when it takes a while. */ readonly tell?: (line: string) => void; readonly timeMs?: number; /** What Omega keeps for its teams. */ readonly brain?: SocietyBrain | undefined } = {}
): Promise<ForgetReport> {
  const needle = query.trim();
  if (needle.length === 0) return { erased: [], failed: [], snapshots: [] };
  const { direct, derived, said, messages, erasedBefore } = await findForgetRecords(store, needle, ctx, options), targets = [...direct, ...derived, ...said];
  const isTurn = turnsOfFacts([...direct.map(({ content }) => content), ...erasedBefore], needle, await heldBeside(store, direct));
  /** What stays: not what could not be erased, and not a fact with the text of one that is gone, which `factsLeft` tells of. */
  const staying = async (gone: readonly MemoryRecord[], failed: readonly MemoryRecord[]): Promise<readonly string[]> =>
    options.isWhole === true ? [] : stayLines(namedFacts((await savedFacts(store, ctx)).filter(({ id, content }) => options.kept?.has(id) !== true && !failed.some((one) => one.id === id) && !gone.some((one) => hasFact(content, one.content))), needle));
  const before = await turnsToErase(store, isTurn);
  if (targets.length + messages.length + before.goes + before.stays === 0) {
    const leftLines = await staying([], []), closest = options.isWhole === true || options.ids !== undefined ? 0 : (await namedFactsIn(store, needle, ctx)).closest.length;
    return { erased: [], failed: [], snapshots: [], ...(leftLines.length > 0 ? { leftLines } : {}), ...(closest > 0 ? { closest } : {}) };
  }
  const whole = unfilteredChatMemory(store), stored = await whole.list(), readable = await idsIn(store), reason = `user /forget: ${needle}`, until = Date.now() + (options.timeMs ?? FORGET_TIME_MS);
  if (direct.length >= MANY_MESSAGES) options.tell?.(`Forgetting ${direct.length} facts. That can take ${Math.ceil(direct.length / 10)} seconds.`);
  // Before the memories, which say whose the original files are. Not those of `said`: there can be no time for one of these.
  requireWritableMemory(whole);
  const media = await mediaOf(whole, [...direct, ...derived], placesBeside(store), readable), withKeptFile = new Set(media.filter((file) => !file.erased).flatMap((file) => file.recordIds));
  // The facts first: whatever stops this, they are gone.
  const done = await eraseFacts(whole, [...longestFirst(direct), ...derived], said, reason, stored, until);
  if (messages.length >= MANY_MESSAGES) options.tell?.(`Taking it out of what memory kept of ${messagesOf(messages.length)}, too. That can take ${Math.min(Math.ceil(messages.length / 20), Math.ceil(FORGET_TIME_MS / 1000))} seconds.`);
  const { cleaned, ...rest } = await takeOutOfMessages(whole, messages, reason, until);
  const mayTell = (record: MemoryRecord): boolean => mayTellOf(record, readable, ctx), taken = cleaned.filter(mayTell), notTaken = rest.failed.filter(({ record }) => mayTell(record));
  const isSaid = new Set(said.map(({ id }) => id)), shown = (record: MemoryRecord): string => targets.includes(record) || readable.has(record.id) ? record.content : FORGET_PLAYBOOK_WORDS;
  const records = done.gone.map(({ record }) => record), summariesErased = summariesGone(done.gone), backups = backupCopiesLeft([...records, ...taken]);
  const left = await factsLeft(store, direct.filter((fact) => records.includes(fact)), ctx, [...done.notYet, ...rest.notYet.filter(mayTell)], undefined, options.isWhole);
  const facts = direct.filter((fact) => records.includes(fact)), heldForTurns = await heldBeside(store, facts), turns = await (await import("./past-turns-erasure.js")).withConfirmedForgetPromptScrub(needle, () => eraseTurns(store, turnsOfFacts([...facts.map(({ content }) => content), ...erasedBefore], needle, heldForTurns), [...facts.map(({ content }) => content), ...erasedBefore]));
  const forTeams = await forgetForTeams(options.brain, [...facts.map(({ content }) => content), ...erasedBefore]), leftLines = [...left.lines, ...(forTeams === undefined ? [] : [forTeams]), ...turns.lines, ...linesOfMedia(media), ...(await staying(direct.filter((fact) => records.includes(fact)), done.failed.map(({ record }) => record)))];
  const stay = facts.length === 0 ? [] : await savedFacts(store, ctx);
  /** Its words stand in a fact that stays. The record itself is looked up: it is gone. */
  const isInOthers = ({ record, verified }: ErasedRecords["gone"][number]): boolean => !verified && facts.includes(record) && !stay.some(({ id }) => id === record.id) && stay.some(({ content }) => hasFact(content, record.content));
  const isGone = (one: ErasedRecords["gone"][number]): boolean => one.verified && !backups.kept.has(one.record.id) && !left.ids.has(one.record.id) && !(forTeams !== undefined && direct.includes(one.record)) && !withKeptFile.has(one.record.id) && !(!turns.isClean && direct.includes(one.record));
  const saidGone = done.gone.filter(({ record }) => isSaid.has(record.id));
  // As the preview has them: what the person asked for, then what was made of it.
  const inOrder = done.gone.filter(({ record }) => !isSaid.has(record.id)).sort((a, b) => targets.indexOf(a.record) - targets.indexOf(b.record));
  return {
    erased: [
      ...inOrder.map((one) => ({ content: shown(one.record), proofSha256: one.proofSha256, verified: isGone(one), ...(isInOthers(one) ? { isInOthers: true as const } : {}) })),
      ...(saidGone.length === 0 ? [] : [{ content: saidWords(saidGone.length), proofSha256: "", verified: saidGone.every(isGone) }]),
      ...(taken.length === 0 ? [] : [{ content: messagesWords(taken.length), proofSha256: "", verified: rest.verified && taken.every(({ id }) => !backups.kept.has(id)) }]),
      ...(turns.erased === 0 ? [] : [{ content: erasedTurnsWords(turns.erased), proofSha256: "", verified: turns.isClean }]),
      ...(turns.keptOut.length === 0 ? [] : [{ content: pastTurnsWords(turns.keptOut.length), proofSha256: "", verified: turns.isClean }])
    ],
    failed: [
      ...done.failed.map((one) => ({ content: shown(one.record), id: one.record.id, reason: one.reason })),
      ...notTaken.slice(0, 1).map(({ record, reason: why }) => ({ content: messagesWords(notTaken.length), id: record.id, reason: why })),
      ...(turns.left === 0 ? [] : [{ content: turnsLeftWords(turns.left), id: PAST_TURNS, reason: turns.failed ?? "the file of past turns could not be changed" }])
    ],
    // What an undo brings back. The messages have their own words still, and a later dream makes a summary again.
    snapshots: turns.ids.length === 0 ? records.filter((record) => !isDreamSummary(record)) : [...records.filter((record) => !isDreamSummary(record)), turnsRecord(pastTurnsBackWords(turns.ids.length), turns.ids)], ...(backups.lines.length > 0 ? { fileLines: backups.lines } : {}), ...(leftLines.length > 0 ? { leftLines } : {}), ...(summariesErased > 0 ? { summariesErased } : {})
  };
}

/** Erases the original files of an ingest that only `records` use, as `omega memory erase` does. */
async function mediaOf(whole: MemoryStore, records: readonly MemoryRecord[], places: PlacesOfTurns | undefined, readable: ReadonlySet<string>): Promise<readonly ErasedMediaFile[]> {
  if (records.length === 0) return [];
  const { eraseMediaOfChat } = await import("../memory-erase-media.js");
  return eraseMediaOfChat({ store: whole as MemoryStore & MediaUseStore, records, root: places?.workspaceRoot ?? process.cwd(), env: places?.env ?? process.env, mayName: ({ id }) => readable.has(id) });
}

function linesOfMedia(media: readonly ErasedMediaFile[]): readonly string[] {
  const gone = media.filter(({ erased }) => erased).length;
  return [
    ...(gone === 0 ? [] : [`${gone === 1 ? "The original file that a forgotten memory was made from is" : `${gone} original files that forgotten memories were made from are`} erased, too. An undo does not bring ${gone === 1 ? "it" : "them"} back.`]),
    ...media.filter(({ erased }) => !erased).map(({ file, reason, isMissing }) => `The original file ${isMissing === true ? "of a forgotten memory was not found" : `${file} is still stored`}: ${reason}.`)
  ];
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
export function derivedRecordCarriesFact(record: MemoryRecord, fact: MemoryRecord): boolean {
  return carriesFact(record.content, fact.content);
}

function carriesFact(text: string, fact: string): boolean {
  const factText = fact.trim().toLowerCase();
  if (factText.length === 0) return false;
  const haystack = text.toLowerCase();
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
): Promise<readonly { readonly content: string; readonly proofSha256: string; readonly verified: boolean }[]> {
  return (await forgetUserFactsReport(store, query, ctx)).erased;
}

/** What was saved on purpose in this project. */
export async function savedFacts(store: MemoryStore, ctx: MemoryProjectScope): Promise<readonly MemoryRecord[]> {
  return (await listProjectMemoryRecords(store, ctx)).filter(savedOnPurpose);
}

/** Which of them `query` names, out of all: a search gives only the best few, and its ranking says nothing about what was meant. */
export async function namedFactsIn(store: MemoryStore, query: string, ctx: MemoryProjectScope): Promise<NamedFacts> {
  return namedFacts(query.trim().length === 0 ? [] : await savedFacts(store, ctx), query);
}

/** The facts that a typed request to forget takes without another question. */
export async function findForgetTargets(
  store: MemoryStore,
  query: string,
  ctx: MemoryProjectScope
): Promise<readonly MemoryRecord[]> {
  return (await namedFactsIn(store, query, ctx)).taken;
}

const RECALL_STOPWORDS = new Set([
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

/** Behind a record that no chat uses. */
export function whyNotUsed(record: MemoryRecord): string {
  const why = notUsedBecause(record);
  return why === undefined ? "" : ` (${why})`;
}

/** The facts that `/memory` shows and no chat uses, each with why. */
export function unusedFactsOf(records: readonly MemoryRecord[]): ReadonlyMap<string, string> {
  const superseded = opSupersededMemoryIds(records);
  const facts = shownFacts(records).filter((record) => userFactContents([record]).length > 0);
  return new Map(
    facts.flatMap((fact) => {
      if (superseded.has(fact.id)) return [[fact.content, "replaced by a newer fact"] as const];
      const why = notUsedBecause(fact);
      return why === undefined ? [] : [[fact.content, why] as const];
    }),
  );
}

/** The facts as `/memory` shows them: superseded facts and duplicate unused copies are hidden. */
export function shownFacts(records: readonly MemoryRecord[]): MemoryRecord[] {
  const superseded = opSupersededMemoryIds(records);
  const liveRecords = records.filter((record) => !superseded.has(record.id));
  const used = new Set(userFactContents(liveRecords.filter((record) => !isMarkedInsideOmega(record))));
  return liveRecords.filter((record) => !isMarkedInsideOmega(record) || !used.has(record.content));
}

export function formatTuiMemoryBoard(
  records: readonly MemoryRecord[],
  options: { readonly jsonRequested?: boolean; readonly livingMemory?: LivingMemoryTelemetry } = {}
): string {
  const superseded = opSupersededMemoryIds(records);
  const facts = records.filter(isUserFactRecord);
  const rest = records.filter((record) => !isUserFactRecord(record));
  const lines: string[] = [`◇ project memory (${records.length})`];
  if (facts.length === 0) {
    lines.push("saved facts: none yet. /remember <fact> stores one.");
  } else {
    lines.push(`saved facts (${facts.length}):`);
    for (const fact of facts) {
      const suffix = superseded.has(fact.id) ? " (replaced)" : whyNotUsed(fact);
      lines.push(`  • ${oneLine(fact.content, MEMORY_FACT_PREVIEW_MAX_CHARS)}${suffix}`);
    }
  }
  if (rest.length > 0) {
    lines.push(`also in this project (${rest.length}):`);
    for (const record of rest) {
      lines.push(`  • ${memoryInspectKind(record)} — ${oneLine(record.content, MEMORY_BOARD_PREVIEW_MAX_CHARS)}${whyNotUsed(record)}`);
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
  const slice = clean.slice(0, Math.max(1, maxChars - 1));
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
  return countNamedUserRecords(store, ownField(ctx, "userId"), (record) => ownField(record, "workspaceId") === ctx.projectId && namesFact(record.content, needle));
}

/** The words of a text in any script, in lower case: runs of letters, marks and digits. */
function wordsOf(text: string): string[] {
  return text.normalize("NFC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

/**
 * Whether two texts say the same, letter by letter: only the case of the first letter, the spacing and one full stop at the end
 * may differ, and quotes around all of it. Every other sign counts: "C#" is not "C++", and "is allergic" is not "is not allergic".
 */
export function isSameText(left: string, right: string): boolean {
  const plain = (text: string): string =>
    text.normalize("NFC").replace(/\s+/gu, " ").trim().replace(/^["“„«'‘‚](.*)["”“»'’‘]$/su, "$1").replace(/ ?[.。।۔｡．]$/u, "").replace(/^\p{L}/u, (letter) => letter.toLowerCase());
  return plain(left) === plain(right);
}

import { MEMORY_SUPERSEDES_METADATA_KEY, type DurableRunStore } from "@omega/core";
import { supersededMemoryIds as opSupersededMemoryIds } from "@omega/memory/machinery";
import { keepTurnsOut as opKeepTurnsOut } from "./forgotten-turns.js";

const EXPLICIT_UPDATE_LEAD_RE =
  /^(?:actually|correction|update|note(?:\s+that)?)\s*[:,]?\s+/iu;

const EXPLICIT_REPLACEMENT_CUE_RE =
  /\b(?:migrated|switched|replaced|rewrote|transitioned|changed|updated|upgraded)\b[\s\S]*\b(?:from\s+[a-z0-9._/-]+\s+to|with|instead\s+of|no\s+longer)\b|\b(?:instead\s+of|no\s+longer)\b|,\s*not\s+[a-z0-9._/-]+/iu;

const EXPLICIT_OLD_VALUE_PATTERNS: readonly RegExp[] = [
  /\bfrom\s+([a-z0-9][a-z0-9._/-]{1,40})\s+to\b/giu,
  /\b(?:instead\s+of|no\s+longer(?:\s+(?:uses?|runs?\s+on|lives?\s+(?:in|at)|is|are))?|replaced)\s+([a-z0-9][a-z0-9._/-]{1,40})\b/giu,
  /,\s*not\s+([a-z0-9][a-z0-9._/-]{1,40})\b/giu,
];

const AUTO_SUPERSEDE_STOP = new Set([
  "the", "and", "for", "that", "this", "with", "from", "our", "your", "their", "now", "uses", "use",
  "using", "runs", "run", "are", "was", "were", "have", "has", "had", "into", "over", "migrated",
  "switched", "replaced", "rewrote", "moved", "changed", "updated", "upgraded", "transitioned",
  "instead", "longer", "legacy", "new", "old", "also", "all", "not", "actually",
]);

/** Nouns that denote a single-valued attribute/slot when used as the head of a fact subject. */
const SINGLE_VALUED_SUBJECT_HEAD_RE =
  /\b(?:region|zone|database|db|server|host|port|manager|runner|branch|url|endpoint|address|city|country|office|timezone|editor|ide|shell|model|provider|language|framework|bucket|cluster|channel|schedule|day|date|time|owner|lead|name|color|colour|theme|version|tier|plan|budget|limit|quota|engine|store|cache|queue|broker|proxy|gateway|domain|email|handle|number|code|locker|registry|tool|stack)\b/iu;

function supersessionSubjectTerms(text: string): ReadonlySet<string> {
  return new Set(
    (text.toLowerCase().match(/[a-z0-9]+/gu) ?? []).filter((w) => w.length >= 3 && !AUTO_SUPERSEDE_STOP.has(w)),
  );
}

interface ParsedFactSlot {
  readonly subject: string;
  readonly slot: string;
  readonly isExplicitUpdate: boolean;
  readonly singleValuedSubject: boolean;
}

const FACT_SLOT_RE =
  /^(?:(?:our|my|the|their|his|her)\s+)?([a-z0-9][a-z0-9 '_-]{0,48}?)\s+(is\s+now|are\s+now|now\s+uses?|now\s+runs?\s+on|is\s+called|is\s+named|is\s+written\s+in|is\s+owned\s+by|is\s+hosted\s+(?:on|in|at)|is\s+deployed\s+(?:to|in|on|at)|is\s+stored\s+(?:in|at|on)|is\s+moored\s+(?:in|at)|is\s+located\s+(?:in|at)|is\s+allergic\s+to|is\s+visiting\s+(?:in|on)|is\s+slow\s+on|lives?\s+(?:in|at)|moved\s+to|runs?\s+on\s+port|uses?\s+port|listens?\s+on\s+port|runs?\s+on|uses?|is|are)\s+(.+?)[.!]?$/iu;

function parseFactSlot(raw: string): ParsedFactSlot | undefined {
  const cleaned = raw.trim().replace(EXPLICIT_UPDATE_LEAD_RE, "");
  const m = FACT_SLOT_RE.exec(cleaned);
  if (!m?.[1] || !m[2] || !m[3]) return undefined;
  const subject = m[1].toLowerCase().replace(/\s+/gu, " ").trim();
  const verb = m[2].toLowerCase().replace(/\s+/gu, " ").trim();
  const value = m[3].toLowerCase().replace(/\s+/gu, " ").trim();
  const singleValuedSubject = SINGLE_VALUED_SUBJECT_HEAD_RE.test(subject);

  if (verb === "is called" || verb === "is named") {
    return { subject, slot: "name", isExplicitUpdate: false, singleValuedSubject };
  }
  if (verb === "is written in") {
    return { subject, slot: "language", isExplicitUpdate: false, singleValuedSubject };
  }
  if (verb === "is owned by") {
    return { subject, slot: "owner", isExplicitUpdate: false, singleValuedSubject };
  }
  if (verb.startsWith("is hosted ") || verb.startsWith("is deployed ")) {
    return { subject, slot: "hosting", isExplicitUpdate: false, singleValuedSubject };
  }
  if (verb.startsWith("is stored ")) {
    return { subject, slot: "storage", isExplicitUpdate: false, singleValuedSubject };
  }
  if (verb.startsWith("is moored ")) {
    return { subject, slot: "mooring", isExplicitUpdate: false, singleValuedSubject };
  }
  if (verb === "is allergic to") {
    return { subject, slot: "allergy", isExplicitUpdate: false, singleValuedSubject };
  }
  if (verb.startsWith("is visiting ")) {
    return { subject, slot: "visit", isExplicitUpdate: false, singleValuedSubject };
  }
  if (verb === "is slow on") {
    return { subject, slot: "performance", isExplicitUpdate: false, singleValuedSubject };
  }
  if (verb.endsWith(" port")) {
    return { subject, slot: "port", isExplicitUpdate: verb.startsWith("now "), singleValuedSubject };
  }
  if (verb.startsWith("lives ") || verb.startsWith("live ") || verb.startsWith("is located ")) {
    return { subject, slot: "location", isExplicitUpdate: false, singleValuedSubject };
  }
  if (verb === "moved to") {
    return {
      subject,
      slot: singleValuedSubject ? "copula-value" : "location",
      isExplicitUpdate: true,
      singleValuedSubject,
    };
  }
  if (verb === "uses" || verb === "use" || verb === "now uses" || verb === "now use") {
    if (/^port\s+\d+/u.test(value)) {
      return { subject, slot: "port", isExplicitUpdate: verb.startsWith("now "), singleValuedSubject };
    }
    return { subject, slot: "uses", isExplicitUpdate: verb.startsWith("now "), singleValuedSubject };
  }
  if (verb === "runs on" || verb === "run on" || verb === "now runs on" || verb === "now run on") {
    if (/^port\s+\d+/u.test(value)) {
      return { subject, slot: "port", isExplicitUpdate: verb.startsWith("now "), singleValuedSubject };
    }
    return { subject, slot: "runs-on", isExplicitUpdate: verb.startsWith("now "), singleValuedSubject };
  }
  const isExplicitUpdate = verb === "is now" || verb === "are now";
  if (/^(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+years?\s+old\b/iu.test(value)) {
    return { subject, slot: "age", isExplicitUpdate, singleValuedSubject };
  }
  const passiveMatch = /^([a-z]{3,}(?:ed|en|wn))\s+(?:by|in|on|at|to|with|for)\b/iu.exec(value);
  if (passiveMatch?.[1]) {
    return { subject, slot: `passive:${passiveMatch[1]}`, isExplicitUpdate, singleValuedSubject };
  }
  const gerundMatch = /^([a-z]{3,}ing)\s+(?:in|on|at|to|with|for)\b/iu.exec(value);
  if (gerundMatch?.[1]) {
    return { subject, slot: `gerund:${gerundMatch[1]}`, isExplicitUpdate, singleValuedSubject };
  }
  const adjMatch = /^(allergic|slow|fast|broken|down|offline|online|healthy|unhealthy)\b/iu.exec(value);
  if (adjMatch?.[1]) {
    return { subject, slot: `state:${adjMatch[1]}`, isExplicitUpdate, singleValuedSubject };
  }
  return { subject, slot: "copula-value", isExplicitUpdate, singleValuedSubject };
}

function extractExplicitReplacedValues(text: string): readonly string[] {
  const out = new Set<string>();
  for (const pattern of EXPLICIT_OLD_VALUE_PATTERNS) {
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(text)) !== null) {
      const tok = (m[1] ?? "").toLowerCase().trim();
      if (tok.length >= 2 && !AUTO_SUPERSEDE_STOP.has(tok)) out.add(tok);
    }
  }
  return [...out];
}

function containsWholeToken(text: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, "iu").test(text);
}

function isExplicitlySavedRecord(record: MemoryRecord): boolean {
  const meta = ownField(record, "metadata");
  const via = meta !== undefined && meta !== null && typeof meta === "object" ? ownField(meta, "via") : undefined;
  return via !== "implicit-turn";
}

/**
 * Identify live prior user-facts in the same tenancy that `newContent` explicitly replaces or updates
 * on the SAME attribute/slot, so temporal updates supersede stale v1 facts WITHOUT ever dropping
 * coexisting distinct facts about the same entity (e.g. "API uses Postgres" + "API uses port 8080").
 */
export function findAutoSupersededFactIds(
  existingRecords: readonly MemoryRecord[],
  newContent: string,
  tenancy: {
    readonly scope: MemoryRecord["scope"];
    readonly workspaceId?: string;
    readonly ownerId?: string;
    readonly agentId?: string;
    readonly allowSupersedeExplicit?: boolean;
  },
): string[] {
  const cleaned = newContent.trim();
  if (cleaned.length === 0) return [];
  const tWorkspaceId = ownField(tenancy, "workspaceId");
  const tOwnerId = ownField(tenancy, "ownerId");
  const tAgentId = ownField(tenancy, "agentId");
  const allowSupersedeExplicit = ownField(tenancy, "allowSupersedeExplicit") !== false;

  const sameTenant = existingRecords.filter(
    (r) =>
      isUserFactRecord(r) &&
      ownField(r, "scope") === tenancy.scope &&
      (tenancy.scope === "user"
        ? ownField(r, "ownerId") === tOwnerId
        : ownField(r, "workspaceId") === tWorkspaceId && ownField(r, "ownerId") === tOwnerId) &&
      ownField(r, "agentId") === tAgentId,
  );
  if (sameTenant.length === 0) return [];
  const alreadySuperseded = opSupersededMemoryIds(sameTenant);
  const live = sameTenant.filter((r) => !alreadySuperseded.has(r.id) && !isSameText(r.content, cleaned));
  if (live.length === 0) return [];

  const hasExplicitReplaceCue = EXPLICIT_REPLACEMENT_CUE_RE.test(cleaned);
  const explicitlyReplacedValues = extractExplicitReplacedValues(cleaned);
  const newTerms = supersessionSubjectTerms(cleaned);
  const newSlot = parseFactSlot(cleaned);
  const matched = new Set<string>();

  for (const older of live) {
    if (!allowSupersedeExplicit && !hasExplicitReplaceCue && isExplicitlySavedRecord(older)) {
      continue;
    }

    if (explicitlyReplacedValues.length > 0) {
      const namesOlderValue = explicitlyReplacedValues.some((val) => containsWholeToken(older.content, val));
      if (namesOlderValue) {
        const oldTerms = supersessionSubjectTerms(older.content);
        let sharedSubject = 0;
        for (const term of oldTerms) {
          if (newTerms.has(term) && !explicitlyReplacedValues.includes(term)) sharedSubject += 1;
        }
        const oldSlot = parseFactSlot(older.content);
        const leadPronoun = (t: string): string | undefined => {
          const m = /^(?:actually|correction|update|note(?:\s+that)?)\s*[:,]?\s*/iu.exec(t.trim());
          const body = (m ? t.trim().slice(m[0].length) : t.trim()).toLowerCase();
          if (/^(?:we|our)\b/u.test(body)) return "we";
          if (/^(?:i|my)\b/u.test(body)) return "i";
          return undefined;
        };
        const samePronoun = leadPronoun(cleaned) !== undefined && leadPronoun(cleaned) === leadPronoun(older.content);
        if (
          sharedSubject >= 1 ||
          samePronoun ||
          (newSlot !== undefined && oldSlot !== undefined && newSlot.subject === oldSlot.subject)
        ) {
          matched.add(older.id);
          continue;
        }
      }
    }

    if (newSlot === undefined) continue;
    const oldSlot = parseFactSlot(older.content);
    if (oldSlot === undefined || newSlot.subject !== oldSlot.subject) continue;
    if (newSlot.slot !== oldSlot.slot) continue;

    if ((newSlot.slot === "uses" || newSlot.slot === "runs-on") && !newSlot.isExplicitUpdate && !newSlot.singleValuedSubject) {
      continue;
    }
    if (newSlot.slot === "copula-value" && !newSlot.singleValuedSubject && !newSlot.isExplicitUpdate) {
      continue;
    }
    matched.add(older.id);
  }
  return [...matched];
}

/**
 * Safely scrub exact whole forgotten fact texts from durable session transcripts without ever
 * touching structural fields (`role`, `createdAt`, `updatedAt`, `chatSavedAt`, `id`, `sessionId`,
 * `type`), without matching single words or raw `/forget` queries, and preserving `0o600` mode
 * and session-store locking.
 */
export async function scrubForgottenFactsFromSessionStore(
  sessionStorePath: string,
  erasedFacts: readonly string[],
  query?: string,
  sessionStore?: DurableRunStore,
): Promise<number> {
  const { scrubForgottenFactsFromSessionStoreImpl } = await import("./session-forget-scrub.js");
  return scrubForgottenFactsFromSessionStoreImpl(sessionStorePath, erasedFacts, query, sessionStore);
}

function sharesDistinctiveCanary(text: string, fact: string): boolean {
  const hay = text.toLowerCase();
  for (const tok of fact.toLowerCase().match(/[a-z0-9]+(?:[_-][a-z0-9]+)+/gu) ?? []) {
    if (tok.length >= 8 && /\d/u.test(tok) && hay.includes(tok)) return true;
  }
  return false;
}

/**
 * Suppresses TrajectDB turns and deletes LivingMemory episode notes carrying superseded v1 facts
 * so stale facts cannot be resurrected into the prompt after being replaced by v2.
 */
export async function suppressSupersededFactArtifacts(
  store: MemoryStore,
  olderTexts: readonly string[],
): Promise<void> {
  if (olderTexts.length === 0) return;
  try {
    opKeepTurnsOut(store, turnsOfFacts(olderTexts, undefined, []));
  } catch {
    // Best-effort trajectory suppression.
  }
  try {
    const all = await store.list();
    for (const rec of all) {
      if (isUserFactRecord(rec)) continue;
      const isEpisode =
        rec.tags.includes("episode") ||
        rec.tags.includes("action_episode") ||
        rec.tags.includes("living_memory") ||
        rec.content.startsWith("Task [");
      if (!isEpisode) continue;
      if (olderTexts.some((older) => carriesFact(rec.content, older))) {
        await store.delete(rec.id).catch(() => false);
      }
    }
  } catch {
    // Best-effort episode cleanup.
  }
}
