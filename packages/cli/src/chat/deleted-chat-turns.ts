/**
 * The past turns of a deleted chat stay in `trajectories.jsonl` (chat-words-left.ts names them), but no chat recalls them.
 * `/delete` adds one line to that file with the name, the folder and the user of the chat, and `omega memory erase` one for each
 * chat it erased. What stands before the line is of the deleted chat, what the chat records after it is recalled as before. The line has no `id` and no `goal`, so a version that
 * does not know it skips it.
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { ownField } from "../own-fields.js";

const DELETED_CHAT = "deletedChat";

/** A chat by the names that its records of past turns have. */
export interface DeletedChat {
  readonly sessionId: string;
  readonly workspace: string;
  readonly userId?: string | undefined;
}

/** A name with a UUID is of one chat only. Any other, such as `main`, another folder can have too. */
export const ONE_CHAT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u;

const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** The same for all records of one chat; undefined for a record that names none. */
function chatKey(row: unknown): string | undefined {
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

/** The ids of the records in `file` that are of a chat deleted after they were written. */
export function deletedTurnIds(file: string): ReadonlySet<string> {
  const deleted = new Set<string>();
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return deleted; // there is nothing to recall either
  }
  if (!text.includes(`"${DELETED_CHAT}"`)) return deleted;
  const seen = new Map<string, string[]>();
  for (const line of text.split("\n")) {
    const row = rowOf(line);
    if (row === undefined) continue;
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
  return deleted;
}
