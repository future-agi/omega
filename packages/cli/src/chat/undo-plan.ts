/**
 * undo-plan.ts: the question before /undo, for both chats: what it is about to take back of which message, in one line. It
 * changes nothing. One file of the last message needs no question: /undo does it and says so, and /redo is the way back.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { regExpReplace } from "../own-fields.js";
import { commandsOfReply, filesLeftAs, type ChatEditHistory } from "./edit-history-recorder.js";
import { named, previewUndo, type EditStep } from "./edit-history-step.js";
import {
  isReadOnlyShellPiece,
  shellWords,
  splitEnvPrefix,
  splitShellPieces,
  unwrapSubshell,
} from "./tui/red-green-shell.js";
import { isTestCommandPiece } from "./tui/red-green-invocation.js";
import type { ChatEditReply } from "./types.js";
import { extractShellWrittenPaths } from "./verify-tree.js";

export interface UndoPlan {
  /** `6 files of your last message: 4 changed, 1 new, 1 deleted. Take back?` */
  readonly question: string;
  /** What stays as it is, and why. */
  readonly notes: readonly string[];
  readonly asks: boolean;
  /** Yes takes something back. Without it only `anyway` does. */
  readonly takes: boolean;
  /** The second answer, for files that changed since the message: `also a.txt (a copy is kept)`. */
  readonly anyway: string | undefined;
}

const KINDS = ["changed", "new", "deleted", "moved"] as const;

export function planUndo(
  history: Pick<ChatEditHistory, "undoStack">,
  options: {
    readonly workspaceRoot: string;
    /** The newest message of the person, also when it changed no file. */
    readonly lastMessage: ChatEditReply | undefined;
    /** Files the chat saw a command write. */
    readonly byCommands?: (reply: ChatEditReply | undefined) => readonly string[];
    /** Say what the last message ran when the question is about an earlier one. The full screen has said it before. */
    readonly tellsLast?: boolean;
  },
): UndoPlan | undefined {
  const step = previewUndo(history, options.workspaceRoot);
  if (step === undefined) return undefined;
  const { reply, kinds, written, removed, left } = step;
  const count = KINDS.reduce((sum, kind) => sum + kinds[kind], 0);
  const changedSince = left.filter(({ force }) => force);
  const since = changedSince.map(({ at }) => at);
  const areGone = changedSince.every(({ gone }) => gone);
  const isOne = since.length === 1;
  const happened = areGone ? (isOne ? "was deleted" : "were deleted") : "changed";
  if (count === 0 && since.length === 0) return undefined;
  const isEarlier =
    reply !== options.lastMessage &&
    !(reply?.command === true && (reply.nth ?? 0) > (options.lastMessage?.nth ?? 0));
  const whose = reply === options.lastMessage ? "your last message" : nameOfReply(reply);
  const what = KINDS.filter((kind) => kinds[kind] > 0);
  const question =
    count === 0
      ? `${named(since)} ${happened} since ${whose}, so /undo leaves ${isOne ? "it" : "them"} alone. Take back anyway?`
      : count === 1
        ? `${[...written, ...removed][0]} of ${whose}: ${what[0]}. Take back?`
        : `${count} files of ${whose}: ${what.map((kind) => `${kinds[kind]} ${kind}`).join(", ")}. Take back?`;
  return {
    question: onOneLine(question),
    notes: [
      ...(options.tellsLast === true && isEarlier
        ? notesOnCommands({ reply: options.lastMessage }).map(
            (note) => `your last message: ${note}`,
          )
        : []),
      ...(count > 0 && since.length > 0
        ? [
            `${named(since)} ${happened} since and ${isOne ? "stays" : "stay"} ${areGone ? "deleted" : isOne ? "as it is" : "as they are"}`,
          ]
        : []),
      ...left.filter(({ force }) => !force).map(({ paths, why }) => `${named(paths)}: ${why}`),
      ...notesOnCommands(step, options.byCommands?.(reply)),
    ].map(onOneLine),
    asks: count !== 1 || since.length > 0 || isEarlier,
    takes: count > 0,
    anyway:
      since.length === 0
        ? undefined
        : onOneLine(
            `${count > 0 ? `also ${named(since)}` : "yes"}${changedSince.some(({ gone }) => !gone) ? " (a copy is kept)" : ""}`,
          ),
  };
}

/** A file name can hold a line break, or what moves the cursor: on the screen it stays on its line. */
export const onOneLine = (text: string): string =>
  regExpReplace(text, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");

/** Did the files, or what the question says about them, change while it was open? */
export const isSameUndoPlan = (one: UndoPlan, other: UndoPlan | undefined): boolean =>
  JSON.stringify(one) === JSON.stringify(other);

export const UNDO_PLAN_CHANGED =
  "The files changed while the question was open, so nothing was taken back. Send /undo again to see how it is now.";
export const UNDO_LEFT = "Nothing was taken back.";
/** The same when the person began a message in place of an answer. */
export const UNDO_LEFT_FOR_MESSAGE = `${UNDO_LEFT} What you type is your next message, and Enter sends it.`;

/** What /undo leaves of the commands of a message: the files the chat saw them write, and all else they did. */
export function notesOnCommands(
  step: Pick<EditStep, "reply">,
  files: readonly string[] = commandsOfReply(step.reply).flatMap(extractShellWrittenPaths),
): readonly string[] {
  const seen = [...new Set(files)];
  const did = namesOfCommands(commandsOfReply(step.reply));
  return [
    ...(seen.length === 0
      ? []
      : [
          `not taken back: ${named(seen)}, changed by a command (/rewind --files shows them and asks)`,
        ]),
    ...(did.length === 0 ? [] : [`what ${named(did)} did stays`]),
  ];
}

/** What these lines ran, each once, without what only looks or tests. */
export function namesOfCommands(lines: readonly string[]): readonly string[] {
  const names = lines.flatMap((line) =>
    splitShellPieces(unwrapSubshell(line)).map(({ text }) => nameOfCommand(text)),
  );
  return [...new Set(names)].filter((name) => name !== undefined);
}

/** The program and its first word, never the whole line, which can hold a secret. Undefined when it only looks or tests. */
function nameOfCommand(text: string): string | undefined {
  const words = shellWords(splitEnvPrefix(text).rest);
  const [program = "", first = ""] = words;
  if (
    !/^[\w./@+-]+$/u.test(program) ||
    /^(?:mkdir|cd|then|do|done|fi|else|for|while|if)$/u.test(program)
  )
    return undefined;
  if (isReadOnlyShellPiece(words.join(" "), isTestCommandPiece)) return undefined;
  return /^[a-z][a-z:-]*$/u.test(first) ? `${program} ${first}` : program;
}

const ASKED_SHOWN = 40;
function nameOfReply(reply: ChatEditReply | undefined): string {
  const name = shortNameOf(reply);
  return name.startsWith('"') ? `your earlier message ${name}` : name;
}

function shortNameOf(reply: ChatEditReply | undefined): string {
  const asked = regExpReplace(onOneLine(reply?.asked ?? ""), /\s+/gu, " ").trim();
  if (reply?.command === true) return asked.startsWith("/") ? asked.split(" ")[0]! : "a command";
  if (asked === "") return "an earlier message";
  const letters = [...asked];
  const shown = letters.slice(0, ASKED_SHOWN).join("").trimEnd();
  return `"${shown}${letters.length > ASKED_SHOWN ? "…" : ""}"`;
}

/** `as before "add tax to the total"`, or `as before this message`: how a message left all these files. */
export function howFilesAreLeft(
  history: ChatEditHistory,
  workspaceRoot: string,
  files: readonly string[],
): string | undefined {
  const left = filesLeftAs(history, workspaceRoot, files);
  if (left === undefined) return undefined;
  return `as before ${left === "same" ? "this message" : shortNameOf(left.before)}`;
}

/**
 * The row under an answer in the line chat, where the full-screen chat has its own: `changed add.js`, or `add.js is as before "add tax"`. It
 * is read from the files, so it is true also when the answer says "undone" and is wrong. Undefined when no file was changed.
 */
export function changedFilesRow(
  history: ChatEditHistory,
  workspaceRoot: string,
  files: readonly string[],
): string | undefined {
  if (files.length === 0) return undefined;
  const list = (names: readonly string[], last: string): string =>
    names.length > 3
      ? `${names.length} files`
      : names.map(onOneLine).join(", ").replace(/, (?=[^,]*$)/u, last);
  const how = howFilesAreLeft(history, workspaceRoot, files);
  if (how !== undefined) return `${list(files, " and ")} ${files.length === 1 ? "is" : "are"} ${how}`;
  const isThere = (name: string): boolean => existsSync(path.resolve(workspaceRoot, name));
  const there = files.filter(isThere);
  const gone = files.filter((name) => !isThere(name));
  return [
    ...(there.length > 0 ? [`changed ${list(there, ", ")}`] : []),
    ...(gone.length > 0 ? [`deleted ${list(gone, ", ")}`] : []),
  ].join(", ");
}
