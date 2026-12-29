/**
 * `/delete` and `omega memory erase` take the past turns of a chat out of `trajectories.jsonl` (trajectory-erasure.ts). No chat
 * recalls those that stay: that cannot be taken out, that may be of another chat too, or that an earlier version left. For them,
 * one line in that file has the name, the folder and the user of the chat. What stands before the line is of the deleted chat, what the chat records after it is recalled as before. The line has no `id` and no `goal`, so a version that
 * does not know it skips it.
 *
 * An erase of a fact adds a line too, with the ids of the turns that stay in the file and have it in their words, and an undo one that takes them back.
 * An erase adds one with the ids of the rows it took out, and nothing else of them: a server can still have copies.
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { ownField } from "../own-fields.js";

const DELETED_CHAT = "deletedChat";
const FORGOTTEN_TURNS = "forgottenTurns";
const ERASED_TURNS = "erasedTurns";

/** A chat by the names that its records of past turns have. */
export interface DeletedChat {
  readonly sessionId: string;
  readonly workspace: string;
  readonly userId?: string | undefined;
}

/** A name with a UUID is of one chat only. Any other, such as `main`, another folder can have too. */
export const ONE_CHAT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u;

/** The names in a line that marks a deleted chat; undefined for any other line. */
export function markedChat(row: unknown): Record<string, unknown> | undefined {
  const chat: unknown =
    row !== null && typeof row === "object"
      ? ownField(row as Record<string, unknown>, DELETED_CHAT)
      : undefined;
  return chat !== null && typeof chat === "object" ? (chat as Record<string, unknown>) : undefined;
}

/** Notes in `file` that the rows with these ids were erased, so that no chat is given the copy that a server has of one. */
export function noteErasedTurns(file: string, ids: readonly string[]): void {
  if (ids.length === 0) return;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const line = { [ERASED_TURNS]: { ids: [...new Set(ids)], at: new Date().toISOString() } };
  if (existsSync(file)) appendLine(file, line);
  else appendFileSync(file, `${JSON.stringify(line)}\n`, { encoding: "utf8", mode: 0o600 });
}

/**
 * Puts rows that an erase took out back into `file`, as they were; one that is there stays as it is. A note in `standard` says that
 * they are no longer erased.
 */
export function putRowsBack(
  file: string,
  rows: readonly { readonly id: string; readonly line: string }[],
  standard: string,
): void {
  if (rows.length === 0) return;
  const there = new Set<unknown>();
  if (existsSync(file))
    for (const line of readFileSync(file, "utf8").split("\n"))
      there.add(ownField(rowOf(line) ?? {}, "id"));
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const text = [...new Map(rows.map((row) => [row.id, row])).values()]
    .filter(({ id }) => !there.has(id))
    .map(({ line }) => `${line}\n`)
    .join("");
  if (text !== "")
    appendFileSync(file, !existsSync(file) || endsLine(file) ? text : `\n${text}`, {
      encoding: "utf8",
      mode: 0o600,
    });
  if (existsSync(standard))
    appendLine(standard, {
      [ERASED_TURNS]: {
        ids: [...new Set(rows.map(({ id }) => id))],
        back: true,
        at: new Date().toISOString(),
      },
    });
}

/** The ids of the rows that an erase took out, as `file` notes them. */
export function erasedTurnIds(file: string): readonly string[] {
  let text: string;
  try {
    if (!statSync(file).isFile()) return [];
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  if (!text.includes(`"${ERASED_TURNS}"`)) return [];
  const erased = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.includes(`"${ERASED_TURNS}"`)) continue;
    const { ids, back } = markOf(ownField(rowOf(line) ?? {}, ERASED_TURNS));
    for (const id of ids) {
      if (back) erased.delete(id);
      else erased.add(id);
    }
  }
  return [...erased];
}

const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** The same for all records of one chat; undefined for a record that names none. */
export function chatKey(row: unknown): string | undefined {
  if (row === null || typeof row !== "object") return undefined;
  const { sessionId, workspace, userId } = {
    sessionId: ownField(row, "sessionId"),
    workspace: ownField(row, "workspace"),
    userId: ownField(row, "userId"),
  };
  if (typeof sessionId !== "string" || sessionId === "") return undefined;
  const folder = ONE_CHAT.test(sessionId) ? null : textOrNull(workspace);
  return [sessionId, textOrNull(userId), folder].map((part) => JSON.stringify(part)).join(" ");
}

function rowOf(line: string): Record<string, unknown> | undefined {
  try {
    const row: unknown = JSON.parse(line);
    return row !== null && typeof row === "object" ? (row as Record<string, unknown>) : undefined;
  } catch {
    return undefined; // a damaged line is no record
  }
}

/**
 * Marks the past turns of `chat` as those of a deleted chat, in each of `files`: a chat that went on with a file of its own has
 * left copies in the first one. A file without a turn of it stays as it is. Throws, after all of them, when one cannot be marked.
 */
export function markChatDeleted(files: readonly string[], chat: DeletedChat): void {
  const failures: unknown[] = [];
  for (const file of new Set(files.map((name) => path.resolve(name)))) {
    try {
      markIn(file, chat);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
}

function markIn(file: string, chat: DeletedChat): void {
  if (!existsSync(file)) return;
  const key = chatKey(chat);
  const isIts = (line: string): boolean => chatKey(rowOf(line)) === key;
  if (key === undefined || !readFileSync(file, "utf8").split("\n").some(isIts)) return;
  appendMarks(file, [chat]);
}

function appendMarks(file: string, chats: readonly DeletedChat[]): void {
  const at = new Date().toISOString();
  const lines = chats.map((chat) => `${JSON.stringify({ [DELETED_CHAT]: { ...chat, at } })}\n`);
  const text = lines.join("");
  appendFileSync(file, endsLine(file) ? text : `\n${text}`, { encoding: "utf8", mode: 0o600 });
}

/** The chats that `files` mark as deleted, by their sessions, with the time of the newest mark; only those that `isIts` names. */
export function chatsMarkedDeleted(
  files: readonly string[],
  isIts: (chat: DeletedChat) => boolean,
): ReadonlyMap<string, string> {
  const marked = new Map<string, string>();
  for (const file of eachFile(files)) {
    let text = "";
    try {
      if (statSync(file).isFile()) text = readFileSync(file, "utf8");
    } catch {
      continue; // it marks nothing
    }
    for (const line of text.split("\n")) {
      if (!line.includes(`"${DELETED_CHAT}"`)) continue;
      const mark: unknown = ownField(rowOf(line) ?? {}, DELETED_CHAT);
      if (mark === null || typeof mark !== "object") continue;
      const [sessionId, workspace, userId, at] = [
        textOrNull(ownField(mark, "sessionId" as never)),
        textOrNull(ownField(mark, "workspace" as never)),
        textOrNull(ownField(mark, "userId" as never)),
        textOrNull(ownField(mark, "at" as never)),
      ];
      if (sessionId === null || workspace === null || at === null) continue;
      if (Number.isNaN(Date.parse(at)) || at <= (marked.get(sessionId) ?? "")) continue;
      if (isIts({ sessionId, workspace, userId: userId ?? undefined })) marked.set(sessionId, at);
    }
  }
  return marked;
}

/** What an erase was for, by the names that records of past turns have. */
export interface ErasedTurns {
  readonly chats: readonly DeletedChat[];
  /** Every chat of this user, also one that no saved session names. */
  readonly userId?: string | undefined;
}

/**
 * Marks the past turns of `erased` in each of `files`, one line for each chat that has a turn to recall there. A file that
 * cannot be read is left out: no chat recalls from it either, and the erase names it. Returns how many turns are marked now that
 * were not before. Throws, after all of them, when a mark cannot be written.
 */
export function markTurnsErased(files: readonly string[], erased: ErasedTurns): number {
  const keys = new Set(erased.chats.map(chatKey));
  const user = ownField(erased, "userId");
  const failures: unknown[] = [];
  let marked = 0;
  for (const file of new Set(files.map((name) => path.resolve(name)))) {
    const { chats, turns } = turnsToMark(file, keys, user);
    if (chats.length === 0) continue;
    try {
      appendMarks(file, chats);
      marked += turns;
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
  return marked;
}

/** The chats in `file` that have one of `keys` or are of `user`, and have a turn that no line marks yet. */
function turnsToMark(
  file: string,
  keys: ReadonlySet<string | undefined>,
  user: string | undefined,
): { readonly chats: readonly DeletedChat[]; readonly turns: number } {
  const none = { chats: [], turns: 0 };
  let text: string;
  try {
    if (!statSync(file).isFile()) return none; // a link to a device: reading it may never end
    text = readFileSync(file, "utf8");
  } catch {
    return none;
  }
  const deleted = deletedTurnIds(file);
  const found = new Map<string, DeletedChat>();
  let turns = 0;
  for (const line of text.split("\n")) {
    const row = rowOf(line);
    const key = chatKey(row);
    if (row === undefined || key === undefined) continue;
    const { id, userId } = { id: ownField(row, "id"), userId: ownField(row, "userId") };
    if (typeof id !== "string" || deleted.has(id)) continue;
    if (!keys.has(key) && (user === undefined || userId !== user)) continue;
    turns += 1;
    found.set(key, {
      sessionId: String(ownField(row, "sessionId")),
      workspace: String(ownField(row, "workspace")),
      ...(typeof userId === "string" ? { userId } : {}),
    });
  }
  return { chats: [...found.values()], turns };
}

/** What a turn has in words: the request, what was learned in it, and the names of its tools. */
export interface PastTurn {
  readonly goal: string;
  readonly lessons: readonly string[];
  readonly toolsUsed: readonly string[];
  readonly userId?: string;
  /** The chat it is of. */
  readonly sessionId?: string;
}
export type NamesTurn = (turn: PastTurn) => boolean;

function pastTurnOf(row: Record<string, unknown>): PastTurn {
  const texts = (name: string): readonly string[] => {
    const value: unknown = ownField(row, name);
    return Array.isArray(value)
      ? value.filter((one): one is string => typeof one === "string")
      : [];
  };
  const userId: unknown = ownField(row, "userId");
  const sessionId: unknown = ownField(row, "sessionId");
  return {
    goal: textOrNull(ownField(row, "goal")) ?? "",
    lessons: texts("lessons"),
    toolsUsed: texts("toolsUsed"),
    ...(typeof userId === "string" ? { userId } : {}),
    ...(typeof sessionId === "string" ? { sessionId } : {}),
  };
}

/** The turns in `file` that `is` names and a chat can still be given. A file that cannot be read gives no chat anything. */
function turnsGiven(file: string, is: NamesTurn): readonly string[] {
  let text: string;
  try {
    if (!statSync(file).isFile()) return [];
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out = deletedTurnIds(file);
  return text.split("\n").flatMap((line) => {
    const row = rowOf(line);
    const id = row === undefined ? undefined : ownField(row, "id");
    return row !== undefined && typeof id === "string" && !out.has(id) && is(pastTurnOf(row))
      ? [id]
      : [];
  });
}

const eachFile = (files: readonly string[]): ReadonlySet<string> =>
  new Set(files.map((name) => path.resolve(name)));

/**
 * Keeps the turns in `files` that `is` names out of every chat from now on, by their ids; `look` only counts them. Returns those
 * that a chat could still be given before. Throws, after all files, when one cannot be written.
 */
export function forgetTurns(
  files: readonly string[],
  is: NamesTurn,
  look = false,
): readonly string[] {
  const found = new Set<string>();
  const failures: unknown[] = [];
  for (const file of eachFile(files)) {
    const ids = turnsGiven(file, is);
    if (ids.length === 0) continue;
    try {
      if (!look) appendLine(file, { [FORGOTTEN_TURNS]: { ids, at: new Date().toISOString() } });
      for (const id of ids) found.add(id);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
  return [...found];
}

/** Takes that back for `ids`, in the files that have them. */
export function recallTurnsAgain(files: readonly string[], ids: readonly string[]): void {
  for (const file of eachFile(files)) {
    if (!existsSync(file)) continue;
    const out = deletedTurnIds(file);
    const back = ids.filter((id) => out.has(id));
    if (back.length > 0)
      appendLine(file, {
        [FORGOTTEN_TURNS]: { ids: back, back: true, at: new Date().toISOString() },
      });
  }
}

function appendLine(file: string, value: object): void {
  const text = `${JSON.stringify(value)}\n`;
  appendFileSync(file, endsLine(file) ? text : `\n${text}`, { encoding: "utf8", mode: 0o600 });
}

/** Whether the file ends with a whole line. A process that was stopped can leave half of one. */
function endsLine(file: string): boolean {
  const fd = openSync(file, "r");
  try {
    const last = Buffer.alloc(1);
    const { size } = fstatSync(fd);
    return size === 0 || (readSync(fd, last, 0, 1, size - 1) === 1 && last[0] === 0x0a);
  } finally {
    closeSync(fd);
  }
}

/** The ids of the records in `file` that no chat is given: those of a chat deleted after they were written, and those with a forgotten fact. */
export function deletedTurnIds(file: string): ReadonlySet<string> {
  const deleted = new Set<string>();
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return deleted; // there is nothing to recall either
  }
  if (![DELETED_CHAT, FORGOTTEN_TURNS].some((mark) => text.includes(`"${mark}"`))) return deleted;
  const forgotten = new Set<string>();
  const seen = new Map<string, string[]>();
  for (const line of text.split("\n")) {
    const row = rowOf(line);
    if (row === undefined) continue;
    const mark: unknown = ownField(row, FORGOTTEN_TURNS);
    if (mark !== undefined) {
      const { ids, back } = markOf(mark);
      for (const id of ids) {
        if (back) forgotten.delete(id);
        else forgotten.add(id);
      }
      continue;
    }
    const ended = chatKey(ownField(row, DELETED_CHAT));
    if (ended !== undefined) {
      for (const id of seen.get(ended) ?? []) deleted.add(id);
      seen.delete(ended);
      continue;
    }
    const key = chatKey(row);
    const id = ownField(row, "id");
    if (key === undefined || typeof id !== "string") continue;
    const ids = seen.get(key);
    if (ids === undefined) seen.set(key, [id]);
    else ids.push(id);
  }
  for (const id of forgotten) deleted.add(id);
  return deleted;
}

function markOf(mark: unknown): { readonly ids: readonly string[]; readonly back: boolean } {
  if (mark === null || typeof mark !== "object") return { ids: [], back: false };
  const ids: unknown = ownField(mark as Record<string, unknown>, "ids");
  return {
    ids: Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [],
    back: ownField(mark as Record<string, unknown>, "back") === true,
  };
}
