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
import type { ChatSessionIndexLookup } from "./session-store-v2.js";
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

/** The chat of this session is deleted: from now on memory takes nothing more of the work that is under way in it. */
export function chatIsDeleted(memory: MemoryStore, sessionId: string): void {
  const chats = chatsIn(memory);
  chats.count += 1;
  chats.deleted.set(sessionId, chats.count);
  chats.late.set(sessionId, new Set(chats.written));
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
  pastTurnsGoWith(memory, bridge);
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
    const ofTeams = await teams?.brain.forgetChat?.({ ...chat, folder: teams.folder }, deletedAt);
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
  return [...new Set([...everyPlaybookMadeOf(stored, said), ...made, ...ordered])];
}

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
export function chatMemoryLines(memory: ForgottenChat): string[] {
  const { erased, going, left, asked, others, unclear } = memory;
  const reason = sanitizeExternalTerminalText(memory.reason ?? "unknown error");
  const saved = [
    ...(asked > 0 ? [`${things(asked)} you asked Omega to remember`] : []),
    ...(others > 0 ? [`${things(others)} Omega learned in it`] : []),
  ].join(" and ");
  let became = "The chat and what memory had kept of it are gone.";
  if (left === undefined) {
    became = `The chat is gone, but memory could not be read (${reason}), so Omega can still know parts of it. Type /delete confirm again to take them out.`;
  } else if (left > 0) {
    became = `The chat is gone, but ${things(left)} that memory had kept of it ${one(left, "is", "are")} still stored (${reason}). Type /delete confirm again to take ${one(left, "it", "them")} out.`;
  } else if (going > 0) {
    became = `The chat is gone, and memory gives nothing of it any more. Of the ${things(erased + going)} it had kept, ${erased} ${one(erased, "is", "are")} erased; the others follow by themselves. Only another chat that is already open in this folder can still be given them until then. If you close Omega before that is done, the next chat in this folder goes on with it.`;
  }
  const stays =
    saved === ""
      ? ""
      : ` ${saved} ${one(asked + others, "is", "are")} still there; /memory shows ${one(asked + others, "it", "them")}.`;
  return [
    "  /history is now empty for this session. Files were not deleted.",
    `  ${became}${stays}`,
    ...memory.copies.map((line) => `  ${sanitizeExternalTerminalText(line)}`),
    ...(unclear === undefined
      ? []
      : [
          `  ${things(unclear.count)} that Omega's teams learned in a chat with this name ${one(unclear.count, "stays", "stay")}, because ${sanitizeExternalTerminalText(unclear.file)} does not say in which folder that was.`,
        ]),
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

/** Finds these chats, and keeps this chat from what memory has of them. */
async function olderDeletions(
  memory: MemoryStore,
  sessions: DurableRunStore & Partial<ChatSessionIndexLookup>,
  own: { readonly projectId: string; readonly sessionId: () => string },
  env?: NodeJS.ProcessEnv,
): Promise<readonly OlderDeletion[]> {
  if (sessions.listSessionIndexEntries === undefined) return [];
  const stored = await wholeOf(memory).list();
  const named = new Set(stored.filter((record) => !savedOnPurpose(record)).flatMap(sessionsOf));
  if (named.size === 0) return [];
  const found: OlderDeletion[] = [];
  for (const entry of await sessions.listSessionIndexEntries()) {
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
export function forgetDeletedChatsLater(...given: Parameters<typeof olderDeletions>): void {
  const [memory] = given;
  const chats = chatsIn(memory);
  let found: Promise<readonly OlderDeletion[]> | undefined;
  const older = (): Promise<readonly OlderDeletion[]> => {
    found ??= olderDeletions(...given).catch(() => []); // the next chat tries again
    return found;
  };
  chats.older = older;
  chats.atFirst = () => {
    setTimeout(() => {
      void older().then(async (deletions) => {
        for (const { chat, deletedAt } of deletions) await forgetChat(memory, chat, deletedAt);
      });
    }, SETTLED_MS).unref();
  };
}

const why = (error: unknown): string => (error instanceof Error ? error.message : String(error));
