/**
 * What memory keeps of a chat goes with the chat (`/delete`): what was said in it, the tasks noted in it, and what was made of
 * them. What a person had saved on purpose stays. An answer can be under way at that moment, here or in another window with the
 * same chat, so memory also takes nothing more from work that began before the deletion.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type {
  DurableRunStore,
  JsonObject,
  MemoryRecord,
  MemorySearchResult,
  MemoryStore,
  OmegaApp,
} from "@omega/core";
import { backupCopiesLeft } from "../memory-backup-copies.js";
import { ownField, regExpTest } from "../own-fields.js";
import { everyPlaybookMadeOf } from "../playbooks-of-users.js";
import type { SocietyBrain } from "../society/brain.js";
import { chatUserMayUse, unfilteredChatMemory } from "./chat-user-memory.js";
import { ONE_CHAT } from "./deleted-chat-turns.js";
import { eraseRecords } from "./erase-records.js";
import { isFixedMember } from "./fixed-member.js";
import { pastTurnsGoWith, turnBeginsAfterForget, windowTurnsGoWith } from "./forgotten-turns.js";
import { isOpenInAnotherChat } from "./live-sessions.js";
import { isUserFactRecord, savedOnPurpose } from "./memory-operator.js";
import { ASSISTANT_REMEMBER_ORIGIN } from "./memory-tools.js";
import type { ChatSessionIndexLookup, ChatSessionStoreV2 } from "./session-store-v2.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import type { TrajectDbBridge } from "./trajectdb-bridge.js";

/** What this window knows of the chats in one memory. The order of events is counted: two can have the same time. */
interface ChatsInMemory {
  count: number;
  /** When the turn or the command that writes now began. */
  began: number;
  /** When this window learned that a chat was deleted, by its session. */
  readonly deleted: Map<string, number>;
  /** The turn in which the model's forget tool ran last, as `began` counts them. */
  forgot?: number;
  /** The records this window wrote since `began`. */
  readonly written: Set<string>;
  /** What was in `written` when this window learned of the deletion: another window can have deleted the chat before that. */
  readonly late: Map<string, ReadonlySet<string>>;
  /** Records on their way out. An erase takes a moment for each, and until then no chat of this window is given them. */
  readonly going: Set<string>;
  /** The erase of a chat that is under way, by its session and the time of its deletion. */
  readonly erasing: Map<string, Promise<Erase>>;
  /** Empties what this window itself remembers of its turns ({@link forgetsTurnsOfDeletedChats}). */
  readonly turns: (() => void)[];
  /** A chat was deleted, and no turn has begun since. */
  isNew: boolean;
  /** What Omega's teams learned, in any chat of this computer, and the folder of this one. */
  teams?: { readonly brain: SocietyBrain; readonly folder: string };
  /**
   * The chats that were deleted before this one was opened and that memory still has something of. Asked for the first time, it
   * looks for them and keeps this chat from their records; every read of memory waits for that.
   */
  older?: () => Promise<readonly OlderDeletion[]>;
  /** Takes them out, some time after the first turn or command. */
  atFirst?: (() => void) | undefined;
}

interface OlderDeletion {
  readonly chat: ChatInMemory;
  /** What is newer is of a chat that went on. */
  readonly deletedAt: string;
}

const chatsByMemory = new WeakMap<MemoryStore, ChatsInMemory>();
const wholeByMemory = new WeakMap<MemoryStore, MemoryStore>();
/** The whole store behind a chat's memory: the look for what is to be hidden reads it, and does not wait for itself. */
const wholeOf = (memory: MemoryStore): MemoryStore =>
  wholeByMemory.get(memory) ?? unfilteredChatMemory(memory);
/** The start of work that goes on beside the turns, such as a background task. */
const besideTurns = new AsyncLocalStorage<number | undefined>();
/** The bounded lookup a store may offer beside `list()` (chat-user-memory.ts reads through it too). */
const FIND_LIVE = Symbol.for("omega.memory.findLive");

function chatsIn(memory: MemoryStore): ChatsInMemory {
  const whole = unfilteredChatMemory(memory);
  const chats = chatsByMemory.get(memory) ??
    chatsByMemory.get(whole) ?? {
      count: 0,
      began: 0,
      deleted: new Map<string, number>(),
      written: new Set<string>(),
      late: new Map<string, ReadonlySet<string>>(),
      going: new Set<string>(),
      erasing: new Map<string, Promise<Erase>>(),
      turns: [],
      isNew: false,
    };
  chatsByMemory.set(whole, chats);
  return chats;
}

/** A turn or a command begins. What it writes is no part of a chat that was deleted before. */
export function memoryWorkBegins(memory: MemoryStore): void {
  turnBeginsAfterForget(memory);
  const chats = chatsIn(memory);
  chats.count += 1;
  chats.began = chats.count;
  chats.written.clear();
  besideTurns.enterWith(undefined);
  if (chats.isNew) for (const forget of chats.turns) forget();
  chats.isNew = false;
  chats.atFirst?.();
  chats.atFirst = undefined;
}

/**
 * For what a window remembers of its turns besides the memory, and for as long as it is open. It does not say of which chat a turn
 * was, so all of it goes when a chat is deleted, and once more when the next turn begins: an answer that was under way has left
 * its own by then.
 */
export function forgetsTurnsOfDeletedChats(memory: MemoryStore, forget: () => void): void {
  windowTurnsGoWith(memory, forget);
  goesWithDeletedChats(memory, forget);
}

/**
 * For what goes with a deleted chat only: a `/forget` leaves it alone. The plan of a team is such a thing, because without it the
 * work that waits cannot go on.
 */
export function goesWithDeletedChats(memory: MemoryStore, forget: () => void): void {
  chatsIn(memory).turns.push(forget);
}

/** The same for the episodes that the runtime keeps of its turns and gives to the later ones. */
export function forgetsEpisodesOfDeletedChats(
  memory: MemoryStore,
  episodes: NonNullable<OmegaApp["runtime"]["embodiment"]>["memory"] | undefined,
): void {
  if (episodes === undefined) return;
  forgetsTurnsOfDeletedChats(memory, () => {
    episodes.import({
      protocol: episodes.protocol,
      backendState: { entries: [], totalWrites: 0, totalReinforcements: 0, totalForgotten: 0 },
      tombstones: [],
      lastConsolidatedAt: 0,
    });
  });
}

/** Runs `work` that goes on beside the turns: a deletion from now on ends what it may write, also when a new turn has begun. */
export function besideTheTurns<T>(memory: MemoryStore, work: () => T): T {
  const chats = chatsIn(memory);
  chats.count += 1;
  return besideTurns.run(chats.count, work);
}

/** The turn, or the work beside the turns, that calls this. */
const turnNow = (chats: ChatsInMemory): number => besideTurns.getStore() ?? chats.began;

/**
 * The model's forget tool runs in this turn. Memory keeps nothing more of such a turn but what a person saves on purpose: its
 * request has the words to forget, and it is written with the answer and the notes of the turn when the turn ends.
 */
export function turnAsksToForget(memory: MemoryStore): void {
  const chats = chatsIn(memory);
  chats.forgot = turnNow(chats);
}

/**
 * The chat of this session is deleted: from now on memory takes nothing more of the work that is under way in it. `isLeft`: this window
 * has gone on to another chat, and what it has of that one's turns stays.
 */
export function chatIsDeleted(memory: MemoryStore, sessionId: string, isLeft = false): void {
  const chats = chatsIn(memory);
  chats.count += 1;
  chats.deleted.set(sessionId, chats.count);
  chats.late.set(sessionId, new Set(chats.written));
  if (isLeft) return;
  chats.isNew = true;
  for (const forget of chats.turns) forget();
}

/** Tells, now and later, whether the work that calls this belongs to a chat as it was before it was deleted. */
function deletedSince(memory: MemoryStore): (sessionId: string) => boolean {
  const chats = chatsIn(memory);
  const began = turnNow(chats);
  return (sessionId) => (chats.deleted.get(sessionId) ?? -1) > began;
}

/** Whether what is written now belongs to a chat as it was before it was deleted. */
export function isOfDeletedChat(memory: MemoryStore, sessionId: string): boolean {
  return deletedSince(memory)(sessionId);
}

/** A field of a value that may be no object. */
const field = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" ? ownField(value, key) : undefined;

/** The sessions a record names. */
function sessionsOf(record: Partial<MemoryRecord>): string[] {
  const named = [field(record, "sessionId"), field(field(record, "metadata"), "sessionId")];
  return named.filter((name): name is string => typeof name === "string" && name !== "");
}

/** The memory of a chat, which takes nothing more of a deleted chat but what a person saves on purpose, and gives nothing of it. */
export function withoutDeletedChats<S extends MemoryStore>(inner: S): S {
  const chats = chatsIn(inner);
  const { going } = chats;
  const memory = new Proxy(inner, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function" || property === "constructor") return value;
      if (property === "put") return putInto(target, target.put);
      if (property === "search") {
        return async (...asked: unknown[]): Promise<MemorySearchResult[]> => {
          await chats.older?.();
          const hits = (await value.apply(target, asked)) as MemorySearchResult[];
          return hits.filter(({ record }) => !going.has(record.id));
        };
      }
      if (property === "list" || property === FIND_LIVE) {
        return async (...asked: unknown[]): Promise<MemoryRecord[]> => {
          await chats.older?.();
          const records = (await value.apply(target, asked)) as MemoryRecord[];
          return records.filter(({ id }) => !going.has(id));
        };
      }
      return isFixedMember(target, property) ? value : (value.bind(target) as unknown);
    },
  });
  chatsByMemory.set(memory, chats);
  wholeByMemory.set(memory, unfilteredChatMemory(inner));
  return memory;
}

function putInto(memory: MemoryStore, put: MemoryStore["put"]): MemoryStore["put"] {
  return async (record, ...rest) => {
    const isDeleted = deletedSince(memory);
    const chats = chatsIn(memory);
    const isKept = savedOnPurpose(record as MemoryRecord);
    const isIts = (): boolean => !isKept && sessionsOf(record).some(isDeleted);
    if (isIts() || (!isKept && chats.forgot === turnNow(chats))) return notKept(record);
    const saved = await put.call(memory, record, ...rest);
    chats.written.add(saved.id);
    if (isIts()) await eraseRecords(unfilteredChatMemory(memory), [saved], REASON, []); // deleted while it was written
    return saved;
  };
}

/** Whoever writes a record gets one back. This one is stored nowhere. */
function notKept(record: Parameters<MemoryStore["put"]>[0]): MemoryRecord {
  const now = new Date().toISOString();
  return { ...record, id: randomUUID(), createdAt: now, updatedAt: now };
}

/**
 * The records of past turns, which take no turn of a chat as it was before it was deleted. `look` finds out whether another
 * window has deleted it.
 */
export function pastTurnsWithoutDeletedChats(
  bridge: TrajectDbBridge,
  memory: MemoryStore,
  look: () => Promise<void>,
): TrajectDbBridge {
  pastTurnsGoWith(memory, bridge, { look, since: () => deletedSince(memory) });
  return {
    ...bridge,
    recordTurn: async (turn) => {
      const isDeleted = deletedSince(memory);
      await look();
      const sessionId = ownField(turn, "sessionId");
      if (sessionId !== undefined && isDeleted(sessionId))
        throw new Error("the chat of this turn was deleted");
      return bridge.recordTurn(turn);
    },
  };
}

/**
 * What Omega's teams learned, the same way: nothing more of a deleted chat, and {@link forgetChat} reaches it. One brain is for
 * all folders, so what is learned from now on says in which one it was.
 */
export function brainWithoutDeletedChats(
  brain: SocietyBrain,
  memory: MemoryStore,
  workspaceRoot: string,
  look: () => Promise<void>,
): SocietyBrain {
  const folder = createHash("sha256")
    .update(path.resolve(workspaceRoot))
    .digest("hex")
    .slice(0, 16);
  chatsIn(memory).teams = { brain, folder };
  let olderTaken: Promise<void> | undefined;
  /** What teams learned in chats that were deleted before goes in one write each, so it is not hidden but taken out. */
  const takeOlder = async (): Promise<void> => {
    for (const { chat, deletedAt } of (await chatsIn(memory).older?.()) ?? [])
      await brain.forgetChat?.({ sessionId: chat.sessionId, folder }, deletedAt)?.catch(() => 0); // the erase says it later
  };
  return {
    ...brain,
    recall: async (query) => {
      olderTaken ??= takeOlder();
      await olderTaken;
      return brain.recall(query);
    },
    contribute: async (learned) => {
      const provenance = ownField(learned, "provenance");
      if (provenance === undefined) return brain.contribute(learned); // it refuses what names no source
      const sessionId = ownField(provenance, "sessionId");
      const isSaved = ownField(provenance, "source") === ASSISTANT_REMEMBER_ORIGIN;
      const isDeleted = deletedSince(memory);
      await look();
      if (sessionId !== undefined && isDeleted(sessionId) && !isSaved)
        return { written: false, reason: "the chat was deleted" };
      return brain.contribute({ ...learned, provenance: { ...provenance, folder } });
    },
  };
}

const REASON = "/delete confirm";

export interface ChatInMemory {
  readonly sessionId: string;
  readonly projectId: string;
  readonly userId?: string | undefined;
  /** An earlier version erased it: only what memory still has from before that goes ({@link NotesLeft}). */
  readonly onlyOlder?: boolean;
}

export interface ForgottenChat {
  /** How many things went. */
  readonly erased: number;
  /** How many are on their way out: the erase goes on, and no chat of this window is given them. */
  readonly going: number;
  /** How many could not be taken out; `reason` says why. Undefined when memory could not be read. */
  readonly left: number | undefined;
  readonly reason?: string;
  /** One line for each copy from before an upgrade that still holds one of them. */
  readonly copies: readonly string[];
  /** What teams learned in a chat with this name, nobody knows in which folder, and the file that has it. It stays. */
  readonly unclear?: { readonly count: number; readonly file: string };
  /** What was saved on purpose in this chat and stays: the facts a person asked for, and everything else. */
  readonly asked: number;
  readonly others: number;
}

/**
 * Whether the record is of this chat. A name such as `main` can be that of another chat in a memory that several projects or
 * people share, so with such a name the record must not name another project or another user.
 */
function isOf(record: MemoryRecord, chat: ChatInMemory): boolean {
  if (!sessionsOf(record).includes(chat.sessionId)) return false;
  if (regExpTest(ONE_CHAT, chat.sessionId)) return true;
  const { project, owner } = {
    project: field(record, "workspaceId"),
    owner: field(record, "ownerId"),
  };
  return (
    (project === undefined || project === chat.projectId) &&
    (owner === undefined || owner === ownField(chat, "userId"))
  );
}

/** Whether Omega made the record of one of `ids` (a summary of several, a fact out of a message). */
function isMadeOf(record: MemoryRecord, ids: ReadonlySet<string>): boolean {
  const metadata = field(record, "metadata");
  return [
    field(metadata, "consolidatedFrom"),
    field(metadata, "sourceRecordIds"),
    field(field(metadata, "fact"), "sourceRecordIds"),
  ]
    .flat()
    .some((id) => typeof id === "string" && ids.has(id));
}

/** An erase under way: what it has come to so far, and its end. */
interface Erase {
  readonly soFar: () => ForgottenChat;
  readonly end: Promise<ForgottenChat>;
}

/**
 * Takes out of memory what is there of a deleted chat: everything up to `deletedAt`, and what work of this window wrote since
 * that had begun before ({@link chatIsDeleted}). The chat can go on under its name, and what memory keeps of that is newer.
 * After `patience` ms it answers with what has gone so far and goes on by itself; `atEnd` gets the end then. Whoever asks for the
 * same erase again waits for nothing.
 */
export async function forgetChat(
  memory: MemoryStore,
  chat: ChatInMemory,
  deletedAt: string,
  patience = Number.POSITIVE_INFINITY,
  atEnd?: (result: ForgottenChat) => void,
): Promise<ForgottenChat> {
  const chats = chatsIn(memory);
  const key = JSON.stringify([chat.sessionId, deletedAt]);
  const running = chats.erasing.get(key);
  const started = running ?? startErase(memory, chat, deletedAt);
  chats.erasing.set(key, started);
  const erase = await started;
  void erase.end.then(() => chats.erasing.delete(key));
  if (!Number.isFinite(patience)) return erase.end;
  if (running !== undefined) return erase.soFar();
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    erase.end,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), patience);
    }),
  ]);
  clearTimeout(timer);
  if (result !== undefined) return result;
  if (atEnd !== undefined) void erase.end.then(atEnd);
  return erase.soFar();
}

/** Every erase holds the file for its writes. The pause after it lets other windows write what they have to. */
const BETWEEN_ERASES_MS = 20;
/**
 * An erase that goes on by itself also holds the keys of whoever types: each time as long as it takes to read and write the
 * whole file. So it rests this many times as long as it worked.
 */
const REST = 2;

const NOTHING: ForgottenChat = { erased: 0, going: 0, left: 0, copies: [], asked: 0, others: 0 };

async function startErase(
  memory: MemoryStore,
  chat: ChatInMemory,
  deletedAt: string,
): Promise<Erase> {
  const { late, going, teams } = chatsIn(memory);
  const whole = wholeOf(memory);
  const written = late.get(chat.sessionId);
  let learned = 0;
  let unclear: ForgottenChat["unclear"];
  let failure: string | undefined;
  try {
    const ofTeams =
      chat.onlyOlder === true
        ? undefined
        : await teams?.brain.forgetChat?.({ ...chat, folder: teams.folder }, deletedAt);
    learned = ofTeams?.taken ?? 0;
    if (teams !== undefined && ofTeams !== undefined && ofTeams.unclear > 0)
      unclear = { count: ofTeams.unclear, file: path.join(teams.brain.dir, "insights-brain.json") };
  } catch (error) {
    failure = `what Omega's teams learned in it: ${why(error)}`;
  }
  let stored: readonly MemoryRecord[];
  try {
    stored = await whole.list();
  } catch (error) {
    const unread = { ...NOTHING, erased: learned, left: undefined, reason: why(error) };
    return { soFar: () => unread, end: Promise.resolve(unread) };
  }
  const all = whatGoes(stored, chat, deletedAt, written);
  const saved = stored
    .filter((record) => isOf(record, chat))
    .filter(
      (record) => savedOnPurpose(record) && chatUserMayUse(record, ownField(chat, "userId")), // what `/memory` shows
    );
  const asked = saved.filter(
    (record) =>
      isUserFactRecord(record) &&
      field(field(record, "metadata"), "origin") !== ASSISTANT_REMEMBER_ORIGIN,
  ).length;
  const kept = {
    asked,
    others: saved.length - asked,
    ...(unclear !== undefined ? { unclear } : {}),
  };
  for (const { id } of all) going.add(id);
  let erased = learned;
  let isBeside = false;
  const goOn = async (): Promise<ForgottenChat> => {
    const gone: MemoryRecord[] = [];
    let took = 0;
    for (const [index, same] of byText(all).entries()) {
      const rest = isBeside ? Math.max(BETWEEN_ERASES_MS, REST * took) : BETWEEN_ERASES_MS;
      if (index > 0) await new Promise((resolve) => setTimeout(resolve, rest));
      const began = performance.now();
      const result = await eraseRecords(whole, same, REASON, stored);
      gone.push(...result.gone.map(({ record }) => record));
      failure ??= result.failed[0]?.reason;
      erased = learned + gone.length;
      took = performance.now() - began;
    }
    // Another window can have taken some of them out meanwhile, so the store says what is left.
    const now = await whole.list().then(
      (records) => new Set(records.map(({ id }) => id)),
      () => undefined,
    );
    const left = all.filter(({ id }) => now?.has(id) ?? !gone.some((record) => record.id === id));
    const teamsLeft = failure?.startsWith("what Omega's teams") === true ? 1 : 0;
    for (const { id } of all) if (!left.some((record) => record.id === id)) going.delete(id);
    return {
      erased: learned + all.length - left.length,
      going: 0,
      left: left.length + teamsLeft,
      ...(left.length + teamsLeft > 0 ? { reason: failure ?? "the store did not delete it" } : {}),
      copies: backupCopiesLeft(all).lines,
      ...kept,
    };
  };
  return {
    soFar: () => {
      isBeside = true; // whoever asks how far it is does not wait for the end
      return { ...NOTHING, erased, going: learned + all.length - erased, ...kept };
    },
    end: goOn().catch((error: unknown) => ({
      ...NOTHING,
      erased,
      left: learned + all.length - erased,
      reason: why(error),
      ...kept,
    })),
  };
}

/**
 * What `omega memory erase --sessions` takes of these chats: the same as `/delete`. The notes on the tasks of a chat name it, but are
 * the project's, so that they were left there, and the next chat was given them.
 */
export const keptOfChats = (
  stored: readonly MemoryRecord[],
  chats: readonly ChatInMemory[],
): readonly MemoryRecord[] => {
  const now = new Date().toISOString();
  return [...new Set(chats.flatMap((chat) => whatGoes(stored, chat, now)))];
};

/** What of `stored` goes with the chat: what was said and noted in it up to `deletedAt`, or is in `late`, and what was made of that. */
function whatGoes(
  stored: readonly MemoryRecord[],
  chat: ChatInMemory,
  deletedAt: string,
  late?: ReadonlySet<string>,
): readonly MemoryRecord[] {
  const said = stored.filter(
    (record) =>
      isOf(record, chat) &&
      !savedOnPurpose(record) &&
      (record.createdAt <= deletedAt || late?.has(record.id) === true),
  );
  const ids = new Set(said.map(({ id }) => id));
  const made = stored.filter(
    (record) => !ids.has(record.id) && !savedOnPurpose(record) && isMadeOf(record, ids),
  );
  // An erase can be cut off, and a later one finds what was made of others only through these, and takes only what is older than
  // the deletion. So what was made goes first, then what is newer.
  const isLate = (record: MemoryRecord): boolean => record.createdAt > deletedAt;
  const ordered = [...said.filter(isLate), ...said.filter((record) => !isLate(record))];
  const all = [...new Set([...everyPlaybookMadeOf(stored, said), ...made, ...ordered])];
  return chat.onlyOlder === true ? all.filter((record) => !isLate(record)) : all;
}

/** Whether an id is of one chat alone, as Omega gives them. A name such as `main` is not: other projects and users have it too. */
export const isNameOfOneChat = (sessionId: string): boolean => regExpTest(ONE_CHAT, sessionId);

/** What memory noted of chats with these names in some project, for nobody or for `userId`. */
export const notesOfSomeProject = (
  stored: readonly MemoryRecord[],
  names: readonly string[],
  userId: string | undefined,
): readonly MemoryRecord[] =>
  stored.filter((record) => {
    const owner = field(record, "ownerId");
    return (
      field(record, "workspaceId") !== undefined &&
      (owner === undefined || owner === userId) &&
      !savedOnPurpose(record) &&
      sessionsOf(record).some((name) => names.includes(name))
    );
  });

/** The records in groups with the same text: one of them alone cannot be confirmed as gone while another one has it. */
function byText(records: readonly MemoryRecord[]): readonly MemoryRecord[][] {
  const groups = new Map<string, MemoryRecord[]>();
  for (const record of records) {
    const same = groups.get(record.content);
    if (same === undefined) groups.set(record.content, [record]);
    else same.push(record);
  }
  return [...groups.values()];
}

const things = (count: number): string => `${count} thing${count === 1 ? "" : "s"}`;
const one = (count: number, single: string, several: string): string =>
  count === 1 ? single : several;

/** The lines of the `/delete` receipt: what became of what memory had kept of the chat, and of what was saved on purpose. */
export function chatMemoryLines(memory: ForgottenChat, hadMessages = true): string[] {
  const { erased, going, left } = memory;
  const reason = sanitizeExternalTerminalText(memory.reason ?? "unknown error");
  // Of a chat without messages, of which memory kept nothing either, nothing can be gone.
  let became = hadMessages || erased > 0 ? "The chat and what memory had kept of it are gone." : "";
  if (left === undefined) {
    became = `The chat is gone, but memory could not be read (${reason}), so Omega can still know parts of it. Type /delete confirm again to take them out.`;
  } else if (left > 0) {
    became = `The chat is gone, but ${things(left)} that memory had kept of it ${one(left, "is", "are")} still stored (${reason}). Type /delete confirm again to take ${one(left, "it", "them")} out.`;
  } else if (going > 0) {
    became = `The chat is gone, and memory gives nothing of it any more. Of the ${things(erased + going)} it had kept, ${erased} ${one(erased, "is", "are")} erased; the others follow by themselves. Only another chat that is already open in this folder can still be given them until then. If you close Omega before that is done, the next chat in this folder goes on with it.`;
  }
  const stays = savedOnPurposeWords(memory);
  return [
    "  /history is now empty for this session. Files were not deleted.",
    ...[[became, stays].filter((part) => part !== undefined && part !== "").join(" ")].flatMap((line) => (line === "" ? [] : [`  ${line}`])),
    ...whatIsBesideMemory(memory),
  ];
}

/** What the person or Omega saved for good in the chat stays. */
function savedOnPurposeWords({ asked, others }: ForgottenChat): string | undefined {
  if (asked + others === 0) return undefined;
  const saved = [
    ...(asked > 0 ? [`${things(asked)} you asked Omega to remember`] : []),
    ...(others > 0 ? [`${things(others)} Omega learned in it`] : []),
  ].join(" and ");
  return `${saved} ${one(asked + others, "is", "are")} still there; /memory shows ${one(asked + others, "it", "them")}.`;
}

const whatIsBesideMemory = ({ copies, unclear }: ForgottenChat): string[] => [
  ...copies.map((line) => `  ${sanitizeExternalTerminalText(line)}`),
  ...(unclear === undefined
    ? []
    : [
        `  ${things(unclear.count)} that Omega's teams learned in a chat with this name ${one(unclear.count, "stays", "stay")}, because ${sanitizeExternalTerminalText(unclear.file)} does not say in which folder that was.`,
      ]),
];

/** The same for a saved chat that was deleted from another one: nobody can type /delete in it again. */
export function savedChatMemoryLines(memory: ForgottenChat): string[] {
  const { erased, going, left } = memory;
  const became =
    left === undefined || left > 0
      ? sanitizeExternalTerminalText(memoryLeftNotice(memory))
      : going > 0
        ? "Omega uses nothing any more of what it remembered of it. That is being taken out now."
        : erased > 0
          ? "What Omega remembered of it is gone too."
          : undefined;
  return [
    ...[became, savedOnPurposeWords(memory)].flatMap((line) =>
      line === undefined ? [] : [`  ${line}`],
    ),
    ...whatIsBesideMemory(memory),
  ];
}

/** The same for `--json`. */
export function chatMemoryFields(memory: ForgottenChat): JsonObject {
  const { erased, going, left, reason, copies, unclear, asked, others } = memory;
  return {
    erased,
    ...(going > 0 ? { going } : {}),
    ...(left !== undefined ? { left } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(copies.length > 0 ? { copies: [...copies] } : {}),
    ...(unclear !== undefined ? { unclear: { ...unclear } } : {}),
    savedOnPurpose: asked + others,
  };
}

/** Said when an erase that went on by itself has ended and something is still there. */
export function memoryLeftNotice({ left, reason }: ForgottenChat): string {
  const what =
    left === undefined ? "What memory had kept" : `${left} of the things that memory had kept`;
  return `${what} of the deleted chat could not be taken out (${reason ?? "unknown error"}), so Omega can still know parts of it. The next chat in this folder tries again.`;
}

/**
 * Takes out what memory still has of chats that were deleted before: when an erase was cut off, or by a version that left it
 * there. A chat that went on after its deletion is left alone here; its records are looked at when it is opened again.
 */
export async function forgetDeletedChats(
  ...given: Parameters<typeof olderDeletions>
): Promise<void> {
  for (const { chat, deletedAt } of await olderDeletions(...given))
    await forgetChat(given[0], chat, deletedAt);
}

/**
 * `omega memory erase --sessions ... --transcripts` of 1.12.0 and later, before 1.14.6, took a chat away and marked its past turns, but
 * left in memory what it had noted of it, and every later chat of the folder was given that. It is taken out once per folder.
 */
export interface NotesLeft {
  /** The chats of this folder that are marked as deleted, by their sessions, and when that was. Undefined when nobody can say. */
  readonly marked: () => ReadonlyMap<string, string> | undefined;
  readonly userId?: string | undefined;
  /**
   * Shows the person at once what was taken away, and says whether it could. Without it nothing is taken away, only kept from the
   * chat.
   */
  readonly tell?: ((line: string) => boolean) | undefined;
}

interface NotesFound {
  readonly chats: readonly OlderDeletion[];
  /** How many notes they are. */
  readonly count: number;
}

/**
 * Finds the notes that were left, and keeps this chat from them: of a chat that is marked as deleted and is not saved any more, from
 * before that mark. Undefined when memory names no such chat, or was looked through before.
 */
async function leftByEarlierVersions(
  memory: MemoryStore,
  sessions: DurableRunStore & Partial<ChatSessionStoreV2>,
  own: Parameters<typeof olderDeletions>[2],
  left: NotesLeft,
  seen: Promise<ChatsNamed>,
): Promise<NotesFound | undefined> {
  const { stored, named, saved } = await seen;
  const there = new Set([own.sessionId(), ...saved.map(({ chatSessionId }) => chatSessionId)]);
  const missing = [...named].filter((sessionId) => !there.has(sessionId));
  const userId = ownField(left, "userId");
  if (missing.length === 0 || sessions.notesTaken === undefined) return undefined;
  if ((await sessions.notesTaken(userId))?.isDone === true) return undefined;
  const marked = left.marked();
  if (marked === undefined) return undefined;
  const notes = new Set<string>();
  const chats = missing.flatMap((sessionId) => {
    const deletedAt = marked.get(sessionId);
    if (deletedAt === undefined) return [];
    const chat = { sessionId, projectId: own.projectId, userId, onlyOlder: true };
    for (const { id } of whatGoes(stored, chat, deletedAt)) notes.add(id);
    return [{ chat, deletedAt }];
  });
  for (const id of notes) chatsIn(memory).going.add(id);
  return { chats, count: notes.size };
}

/**
 * Takes them out and says how many they were. The number is noted before the first one goes and until a person has read it: a chat can be
 * closed at any moment, and then the next one says it.
 */
async function takeNotesLeft(
  memory: MemoryStore,
  sessions: DurableRunStore & Partial<ChatSessionStoreV2>,
  found: NotesFound | undefined,
  from: NotesLeft,
): Promise<void> {
  const [tell, user] = [ownField(from, "tell"), ownField(from, "userId")];
  if (tell === undefined || sessions.notesTaken === undefined) return;
  const note = async (isDone: boolean, untold: number): Promise<void> =>
    sessions.noteNotesTaken?.(user, { isDone, untold });
  const before = (await sessions.notesTaken(user)) ?? { isDone: false, untold: 0 };
  let { isDone, untold } = before;
  const copies = new Set<string>();
  if (found !== undefined && !isDone) {
    const all = Math.max(untold, found.count);
    if (all > 0) await note(false, all);
    let stay = 0;
    for (const { chat, deletedAt } of found.chats) {
      const { left, copies: ofThese } = await forgetChat(memory, chat, deletedAt);
      stay += left ?? found.count;
      for (const line of ofThese) copies.add(line);
    }
    isDone = stay === 0;
    untold = Math.max(before.untold, all - stay);
    await note(isDone, untold);
  }
  if (untold > 0 && tell([notesTakenLine(untold), ...copies].join(" "))) await note(isDone, 0);
}

const notesTakenLine = (count: number): string =>
  count === 1
    ? "Taken out of this folder's memory: 1 note from an erased chat. An earlier version of Omega had left it there when it erased the chat."
    : `Taken out of this folder's memory: ${count} notes from erased chats. An earlier version of Omega had left them there when it erased the chats.`;

/** What is in memory, the chats that it names, and the saved ones. Both looks at the start go by it, so it is read once. */
interface ChatsNamed {
  readonly stored: readonly MemoryRecord[];
  readonly named: ReadonlySet<string>;
  readonly saved: Awaited<ReturnType<ChatSessionIndexLookup["listSessionIndexEntries"]>>;
}

async function chatsNamed(
  memory: MemoryStore,
  sessions: Partial<ChatSessionIndexLookup>,
): Promise<ChatsNamed> {
  const none = { stored: [], named: new Set<string>(), saved: [] };
  if (sessions.listSessionIndexEntries === undefined) return none;
  const stored = await wholeOf(memory).list();
  const named = new Set(stored.filter((record) => !savedOnPurpose(record)).flatMap(sessionsOf));
  return named.size === 0 ? none : { stored, named, saved: await sessions.listSessionIndexEntries() };
}

/** Finds these chats, and keeps this chat from what memory has of them. */
async function olderDeletions(
  memory: MemoryStore,
  sessions: DurableRunStore & Partial<ChatSessionIndexLookup>,
  own: { readonly projectId: string; readonly sessionId: () => string },
  env?: NodeJS.ProcessEnv,
  seen = chatsNamed(memory, sessions),
): Promise<readonly OlderDeletion[]> {
  const { stored, named, saved } = await seen;
  const found: OlderDeletion[] = [];
  for (const entry of saved) {
    const { id, chatSessionId, projectId, turns } = entry;
    if (turns > 0 || chatSessionId === undefined || !named.has(chatSessionId)) continue;
    if (chatSessionId === own.sessionId()) continue;
    const deletedAt = field((await sessions.get(id))?.metadata, "deletedAt");
    if (typeof deletedAt !== "string") continue;
    // A chat that no window has open has written nothing since that is not of the deleted one.
    const isOpen = await isOpenInAnotherChat((sessionId) => sessionId === chatSessionId, env);
    const chat = {
      sessionId: chatSessionId,
      projectId: projectId ?? own.projectId,
      userId: ownField(entry, "userId"),
    };
    const until = isOpen ? deletedAt : new Date().toISOString();
    for (const { id: record } of whatGoes(stored, chat, until)) chatsIn(memory).going.add(record);
    found.push({ chat, deletedAt: until });
  }
  return found;
}

/** How long after the first turn or command a chat takes them out: what the person has just asked for comes first. */
const SETTLED_MS = 5_000;

/**
 * The same for a chat that opens now. It is given nothing of these chats from its first read of memory on. They are taken out
 * some time after the first turn or command, not before: a chat that is only opened changes nothing in a folder that the person
 * has not said yes to.
 */
export function forgetDeletedChatsLater(
  memory: MemoryStore,
  sessions: Parameters<typeof olderDeletions>[1],
  own: Parameters<typeof olderDeletions>[2],
  env?: NodeJS.ProcessEnv,
  left?: NotesLeft,
): void {
  const chats = chatsIn(memory);
  let found: Promise<readonly OlderDeletion[]> | undefined;
  let notes: Promise<NotesFound | undefined> | undefined;
  const older = async (): Promise<readonly OlderDeletion[]> => {
    if (found === undefined) {
      const seen = chatsNamed(memory, sessions);
      // The next chat tries again.
      found = olderDeletions(memory, sessions, own, env, seen).catch(() => []);
      if (left !== undefined)
        notes = leftByEarlierVersions(memory, sessions, own, left, seen).catch(() => undefined);
    }
    await notes;
    return found;
  };
  chats.older = older;
  chats.atFirst = () => {
    setTimeout(() => {
      void older().then(async (deletions) => {
        for (const { chat, deletedAt } of deletions) await forgetChat(memory, chat, deletedAt);
        if (left !== undefined)
          await takeNotesLeft(memory, sessions, await notes, left).catch(() => undefined);
      });
    }, SETTLED_MS).unref();
  };
}

const why = (error: unknown): string => (error instanceof Error ? error.message : String(error));
