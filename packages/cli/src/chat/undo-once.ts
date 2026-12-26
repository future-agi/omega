/**
 * undo-once.ts: within one message of the person an undo stays. "Undo that" has no tool of its own, the model writes the old text back.
 * One that reads the order again before its next step took its own undo back, and that back again, and at the end the person had what they
 * wanted to be rid of. So a file tool is refused when all that this message has done to the file was to take an earlier change back, and
 * the call would bring that change back at once.
 *
 * Everything else goes on: a file that Omega works on goes out and back as often as the work needs it. A tool that does more than read
 * files lifts it each time (a test has to fail without the fix, then the fix goes back in), and so does what the person writes meanwhile.
 * `/undo` and `/redo` do not come by here.
 */
import { shellCommandOnlyLooks } from "./tui/red-green-shell.js";
import type { ChatEditReply } from "./types.js";

/** The model reads this. */
export const ALREADY_UNDONE = "Already undone; ask the person before you bring it back.";

/** What is in a file; undefined when there is none. */
export type Content = string | undefined;

/** One change of one file. */
export interface FileChange {
  /** Its place among all changes of the chat. */
  readonly at: number;
  readonly reply: ChatEditReply | undefined;
  readonly before: Content;
  readonly after: Content;
  /** A move has two files: whether the whole of it took an earlier change back. For a change of one file it is not said. */
  readonly isWholeUndo?: boolean;
}

/** How many changes there were when, within one message, something did more than read files, first and last, and the person wrote last. */
interface Since {
  readonly workedFirst: number;
  readonly worked: number;
  readonly wrote: number;
}
const NEVER: Since = { workedFirst: Number.POSITIVE_INFINITY, worked: -1, wrote: -1 };
const since = new WeakMap<ChatEditReply, Since>();
const sinceOf = (reply: ChatEditReply): Since => since.get(reply) ?? NEVER;

/** These read files, or are the change itself. */
const FILES_ONLY: ReadonlySet<string> = new Set([
  "edit_file",
  "extract_pdf",
  "file_delete",
  "file_list",
  "file_move",
  "file_read",
  "file_write",
  "find_files",
  "grep",
  "view_image",
]);

/** A tool runs. `name` is undefined for one that is not Omega's own, `command` the line of a shell. */
export function toolRuns(
  reply: ChatEditReply,
  changes: number,
  name: string | undefined,
  command: string | undefined,
): void {
  if (name !== undefined && FILES_ONLY.has(name)) return;
  if (command !== undefined && shellCommandOnlyLooks(command)) return;
  const known = sinceOf(reply);
  since.set(reply, {
    ...known,
    workedFirst: Math.min(known.workedFirst, changes),
    worked: changes,
  });
}

export function personWrote(reply: ChatEditReply, changes: number): void {
  since.set(reply, { ...sinceOf(reply), wrote: changes });
}

/** What each message did to the file as a whole. What stood there only in the middle of one was never its state for the person. */
function messagesOf(
  changes: readonly FileChange[],
): readonly Pick<FileChange, "reply" | "before" | "after">[] {
  const messages: { reply: ChatEditReply | undefined; before: Content; after: Content }[] = [];
  for (const { reply, before, after } of changes) {
    const last = messages.at(-1);
    if (last !== undefined && last.reply === reply && reply !== undefined) last.after = after;
    else messages.push({ reply, before, after });
  }
  return messages;
}

/** Where the changes of this message begin, and what the file held before each older message. */
function parts(
  changes: readonly FileChange[],
  reply: ChatEditReply,
  from = -1,
): { readonly own: readonly FileChange[]; readonly older: ReadonlySet<Content> } {
  const first = changes.findIndex((one) => one.reply === reply && one.at >= from);
  const end = first < 0 ? changes.length : first;
  return {
    own: changes.slice(end),
    older: new Set(messagesOf(changes.slice(0, end)).map(({ before }) => before)),
  };
}

/** Whether the last change of a file, made in this message, took a change of an earlier message back. */
export function tookBack(changes: readonly FileChange[], reply: ChatEditReply): boolean {
  const { own, older } = parts(changes, reply, sinceOf(reply).wrote);
  const last = own.at(-1);
  return last !== undefined && last.after !== own[0]!.before && older.has(last.after);
}

/** Whether `next` in a file brings back what this message took back. `changes` are those of this file, oldest first. */
export function bringsBack(
  changes: readonly FileChange[],
  reply: ChatEditReply,
  next: Content,
): boolean {
  const { worked, wrote } = sinceOf(reply);
  const { own, older } = parts(changes, reply, wrote);
  const last = own.at(-1);
  if (last === undefined || last.isWholeUndo === false || worked > last.at) return false;
  const start = own[0]!.before;
  const isUndo = ({ after }: FileChange): boolean => after !== start && older.has(after);
  // Once more than an undo was done to the file, it is work.
  if (!isUndo(last) || own.slice(0, -1).some(isUndo)) return false;
  return next !== last.after && own.some(({ before }) => before === next);
}

/**
 * What a file with the content `now` is like at the end of a message that changed it: `same` when nothing is left of the changes, or the
 * earlier message before which it was like that. Undefined when it is neither, or nobody knows. A message that itself only took something
 * back is not named: "change it again" is a change, although the file was like that before "undo that".
 */
export function leftAs(
  changes: readonly FileChange[],
  reply: ChatEditReply,
  now: Content,
): "same" | { readonly before: ChatEditReply | undefined } | undefined {
  const { own } = parts(changes, reply);
  const [first] = own;
  if (first === undefined) return undefined;
  const earlier = changes.slice(0, changes.length - own.length);
  if (now === first.before) {
    // A command that ran before the first change can have changed the file too.
    const isStart = sinceOf(reply).workedFirst > first.at || earlier.at(-1)?.after === first.before;
    return isStart ? "same" : undefined;
  }
  const seen = new Set<Content>([changes[0]!.before]);
  let found: Pick<FileChange, "reply"> | undefined;
  for (const one of messagesOf(earlier)) {
    if (one.before === now && !seen.has(one.after)) found = one;
    seen.add(one.after);
  }
  return found === undefined ? undefined : { before: found.reply };
}
