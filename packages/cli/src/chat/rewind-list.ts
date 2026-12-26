/**
 * rewind-list.ts: what `/rewind` in the full screen knows about the person's own messages: which there are, what Omega did
 * to files since each of them, and what of that can be taken back. The chat itself is cut by `editTranscriptTurn`, which
 * leaves the longer chat among the saved ones.
 *
 * Files are taken back by the rule of `/undo`, not from a checkpoint: a checkpoint also holds what a command or the person
 * changed, and cannot tell it from what Omega changed. A file goes back only when it is exactly as Omega's own file tools
 * left it, and all their changes to it follow one after the other. Any other file stays as it is, and is named.
 */
import {
  commandsOfReply,
  shownName,
  sidesOf,
  type ChatEditHistory,
} from "./edit-history-recorder.js";
import { named, stepEditHistory, type EditStep } from "./edit-history-step.js";
import type { ChatEditDelta, ChatEditReply } from "./types.js";
import { namesOfCommands, onOneLine } from "./undo-plan.js";

/** One message that a person can go back to. */
export interface RewindPoint {
  /** Its number, as the transcript counts messages. */
  readonly turn: number;
  readonly text: string;
  /** The files that Omega's own file tools changed in its answer. */
  readonly files: readonly string[];
}

/** What "Chat and files" does to the files, and what it leaves. */
export interface RewindFiles {
  /** They get the text back that they had before the message. */
  readonly back: readonly string[];
  /** Omega made them since, so they go. */
  readonly gone: readonly string[];
  /** What stays, and why: one sentence each. */
  readonly stays: readonly string[];
}

export const REWIND_FILES_CHANGED =
  "The files changed while the question was open, so nothing was taken back. /rewind shows how it is now.";

/** The answer to a message that stands in the chat now. */
export interface AnswerOfMessage {
  readonly reply: ChatEditReply;
  /** Its number, or that of the first try when the same message ran more than once. */
  readonly since: number;
}

/** Where a message stands among everything Omega did since this chat was opened. */
export interface RewindPlace {
  /** What came with this number and later came after the message. */
  readonly since: number;
  /** Its answer is not known, or only that of a later message: what was done before then stays. */
  readonly isOlder: boolean;
}

/**
 * `answers`: by message, oldest first. An answer belongs to its row in the open chat and never to a message with the same
 * words: people write "go on" again and again. A chat that is opened, also one that was open before, has new rows, so what
 * was done in another chat meanwhile is never counted here.
 */
export function placeOf(
  answers: readonly (AnswerOfMessage | undefined)[],
  message: number,
): RewindPlace {
  const own = answers[message];
  if (own !== undefined) return { since: own.since, isOlder: false };
  const later = answers.slice(message + 1).find((answer) => answer !== undefined);
  return { since: later?.since ?? Number.POSITIVE_INFINITY, isOlder: true };
}

export interface RewindFilesOptions extends RewindPlace {
  readonly workspaceRoot: string;
  /** The answers of this process. */
  readonly replies: readonly ChatEditReply[];
  /** The files that commands were seen to write, by answer. */
  readonly byCommands: readonly {
    readonly reply: ChatEditReply;
    readonly paths: readonly string[];
  }[];
}

type Stacks = Pick<ChatEditHistory, "undoStack" | "redoStack">;

const isSince = (reply: ChatEditReply | undefined, since: number): boolean =>
  reply !== undefined && reply.command !== true && (reply.nth ?? 0) >= since;

/** The names of the files that Omega's own file tools changed in one answer. */
export function filesOfAnswer(
  history: Pick<ChatEditHistory, "undoStack">,
  workspaceRoot: string,
  answer: AnswerOfMessage | undefined,
): readonly string[] {
  if (answer === undefined) return [];
  const its = history.undoStack.filter(
    ({ reply }) => isSince(reply, answer.since) && (reply?.nth ?? 0) <= (answer.reply.nth ?? 0),
  );
  return [...new Set(its.flatMap(sidesOf).map((one) => onOneLine(shownName(workspaceRoot, one))))];
}

/** What going back to before this message would do to the files. Nothing changes. */
export function planRewindFiles(
  history: Pick<ChatEditHistory, "undoStack">,
  options: RewindFilesOptions,
): RewindFiles {
  const step = takeBack({ undoStack: history.undoStack, redoStack: [] }, options, true);
  return filesOfStep(step, options);
}

/** Does it. `/redo` brings all of it back at once, and what stays behind stays in `/undo`. */
export function rewindFiles(
  history: Stacks,
  options: RewindFilesOptions,
  message: ChatEditReply,
): RewindFiles {
  const redone: ChatEditDelta[] = [];
  const step = takeBack(
    { undoStack: history.undoStack, redoStack: redone },
    options,
    false,
    message,
  );
  if (redone.length > 0) history.redoStack.splice(0, history.redoStack.length, ...redone);
  return filesOfStep(step, options);
}

/** All changes since the message count as those of one answer: a file goes back whole or not at all. */
function takeBack(
  { undoStack, redoStack }: Stacks,
  { since, workspaceRoot }: RewindFilesOptions,
  dryRun: boolean,
  message: ChatEditReply = { turn: 0 },
): EditStep | undefined {
  const reply = { ...message };
  const originals = new Map<ChatEditDelta, ChatEditDelta>();
  for (const edit of undoStack)
    if (isSince(edit.reply, since)) originals.set({ ...edit, reply }, edit);
  const step = stepEditHistory(
    "undo",
    { undoStack: [...originals.keys()], redoStack },
    { workspaceRoot, wholeReply: true, force: false },
    dryRun,
  );
  if (!dryRun) {
    const done = new Set(redoStack.map((edit) => originals.get(edit)));
    undoStack.splice(0, undoStack.length, ...undoStack.filter((edit) => !done.has(edit)));
  }
  return step;
}

function filesOfStep(step: EditStep | undefined, options: RewindFilesOptions): RewindFiles {
  const { written = [], removed = [], left = [] } = step ?? {};
  const answers = options.replies.filter((reply) => isSince(reply, options.since));
  const told = new Set([...written, ...removed, ...left.flatMap(({ paths }) => paths)]);
  const commandFiles = options.byCommands
    .filter(({ reply }) => isSince(reply, options.since))
    .flatMap(({ paths }) => paths)
    .filter((file) => !told.has(file));
  const changed = left.filter(({ force, gone }) => force && !gone).flatMap(({ paths }) => paths);
  const deleted = left.filter(({ force, gone }) => force && gone).flatMap(({ paths }) => paths);
  const commands = namesOfCommands(answers.flatMap(commandsOfReply));
  return {
    back: written.map(onOneLine).sort(),
    gone: removed.map(onOneLine).sort(),
    stays: [
      ...sentence(
        changed,
        "stays as it is: you or a command changed it since.",
        "stay as they are: you or a command changed them since.",
      ),
      ...sentence(
        deleted,
        "stays deleted: you or a command deleted it since.",
        "stay deleted: you or a command deleted them since.",
      ),
      ...left
        .filter(({ force }) => !force)
        .flatMap(({ paths, why }) =>
          sentence(paths, `stays as it is: ${why}.`, `stay as they are: ${why}.`),
        ),
      ...sentence(
        commandFiles,
        "stays as it is: a command wrote it.",
        "stay as they are: commands wrote them.",
      ),
      ...(commands.length === 0 ? [] : [`What ${named(commands)} did is not taken back.`]),
      ...(options.isOlder ? ["What Omega changed earlier in this chat stays."] : []),
    ].map(onOneLine),
  };
}

function sentence(files: readonly string[], one: string, more: string): readonly string[] {
  const names = [...new Set(files)];
  return names.length === 0 ? [] : [`${named(names)} ${names.length === 1 ? one : more}`];
}

/** `cart.js as it was, hello.js goes away`; empty when no file changes. */
export function rewindFilesInWords({ back, gone }: Pick<RewindFiles, "back" | "gone">): string {
  return [
    ...(back.length === 0
      ? []
      : [`${named(back)} as ${back.length === 1 ? "it was" : "they were"}`]),
    ...(gone.length === 0 ? [] : [`${named(gone)} ${gone.length === 1 ? "goes" : "go"} away`]),
  ].join(", ");
}

/** The first words of a message, on one line. */
export function firstWords(text: string, atMost = 60): string {
  const letters = [...onOneLine(text).trim()];
  return letters.length <= atMost
    ? letters.join("")
    : `${letters.slice(0, atMost).join("").trimEnd()}…`;
}

/** What the chat says once it went back. `files`: what happened to them, or undefined when only the chat went back. */
export function rewoundLine(message: string, files: RewindFiles | undefined): string {
  const did = files === undefined ? "The files stay as they are." : rewindFilesInWords(files);
  return [
    `Back to before "${firstWords(message)}".${did.length === 0 ? "" : ` ${did}${did.endsWith(".") ? "" : "."}`}`,
    ...(files?.stays ?? []),
    "The longer chat is still there: /resume shows it.",
  ].join("\n");
}
