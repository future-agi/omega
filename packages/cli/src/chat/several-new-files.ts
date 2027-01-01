/**
 * several-new-files.ts: new files that Omega writes in one answer are one question, as its renames are (edit-yes.ts).
 *
 * "Make me a tiny website" is one wish. Three cards for it, one behind the other, taught people to press Enter without reading. The one card
 * holds the whole text of every file, each under its own name, and is read like the card of one long file. A yes is for exactly these calls,
 * each once: the next ones say who they are, and what they would write, by the sum of all their arguments.
 *
 * A file has a card of its own whenever it is not a plain new file in the open folder: it exists, programs or Omega take orders from it, its path
 * is hidden, a rule asks about it, or somebody else's text can have led to it. Rules: release notes of 1.15.0 and the tests beside this file.
 */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import type { JsonObject, ToolCall } from "@omega/core";
import { ownField, ownJsonCopy } from "../own-fields.js";
import { textTooLongToShow, writeApprovalPreviewWithCount } from "./approval-edit-preview.js";
import { editsAnswer } from "./command-yes.js";
import { answerToEdit, type EditAnswer, type EditAnswers } from "./edit-yes.js";
import { folderForEdits, placeIn, placeOnDisk } from "./looking-commands.js";
import { isReadBeforeYes } from "./read-before-yes.js";
import type { CardYes } from "./types.js";
import { countLines } from "./utils.js";

/** More files are the next question. */
const MOST_FILES = 12;
/** With more files the card is a list to walk through, and no Enter alone says yes to it. */
const MOST_FILES_FOR_AN_ENTER = 6;
/** A window needs so many rows besides the names: the sentence, some lines of text, the choices, the rows at the bottom. */
const ROWS_BESIDES = 14;

export interface Where extends EditAnswers {
  /** The level of the chat. A yes that was given at another one does not count. */
  readonly level: string;
  /** Whether something asks about exactly this call, whatever was answered: a rule of the company or of the person, a character that nobody sees. */
  readonly asksAlone: (args: JsonObject) => boolean;
}

/** One file of the card. */
interface NewFile {
  readonly callId: string;
  /** From the open folder, with `/`. */
  readonly name: string;
  readonly text: string;
  /** The real place, in one spelling: a Mac has one file for `A.txt` and `a.txt`. */
  readonly place: string;
  /** This very call here and now, for the yes that comes before its turn. */
  readonly key: string;
  readonly answer: EditAnswer;
}

export interface SeveralNewFiles {
  readonly files: readonly { readonly name: string; readonly text: string }[];
  /** `write 3 new files`: for a notice and a record, where no text stands beside it. */
  readonly command: string;
  /** The text of the card: every file under a line with its name. */
  readonly detail: string;
  readonly card: CardYes;
  /** What the yes for all edits keeps. */
  readonly keep: () => void;
  /** The person has answered this card, and not a question about its first file alone. */
  readonly answered: (isYes: boolean) => void;
}

const isMissing = (file: string): boolean => {
  try {
    return lstatSync(file, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
};
export const inOneSpelling = (place: string): string => place.normalize("NFC").toLowerCase();

/** Says itself that it is a program to start. One that says so by its name has a card of its own ({@link isReadBeforeYes}). */
const isProgram = ({ text }: NewFile): boolean => text.startsWith("#!");

/** The call as one of several, or undefined when it needs a card of its own. */
function newFileOf(where: Where, callId: string, args: unknown): NewFile | undefined {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
  const given = args as JsonObject;
  const [named, text, mode] = [
    ownField(given, "path"),
    ownField(given, "content"),
    ownField(given, "mode"),
  ];
  if (typeof named !== "string" || named === "" || typeof text !== "string") return undefined;
  if (Object.keys(given).some((key) => !["path", "content", "mode"].includes(key)))
    return undefined;
  if (mode !== undefined && mode !== "overwrite") return undefined;
  // The home folder of the person: other places read it so before the gate does (home-path.ts), here it is not read yet.
  if (named.startsWith("~")) return undefined;
  const root = folderForEdits(where.root)?.root;
  const target = path.resolve(where.root, named);
  const place = placeOnDisk(target);
  const name = root === undefined || place === undefined ? undefined : placeIn(root, place);
  if (place === undefined || name === undefined || name === ".") return undefined;
  if (!isMissing(target) || !isMissing(place)) return undefined;
  if (name.split("/").some((part) => part.startsWith(".") || part === "node_modules"))
    return undefined;
  if (isReadBeforeYes(place)) return undefined;
  const answer = answerToEdit(where, { write: named });
  if (
    answer?.keep === undefined ||
    answer.card.always !== undefined ||
    answer.card.loadedAlone === true
  )
    return undefined;
  if (where.asksAlone(given) || textTooLongToShow(named, undefined, text) !== undefined)
    return undefined;
  if (
    writeApprovalPreviewWithCount(named, undefined, text, Number.POSITIVE_INFINITY)
      .maskedSpanCount > 0
  )
    return undefined;
  return {
    callId,
    name,
    text,
    place: inOneSpelling(place),
    key: keyOf(where, given, place),
    answer,
  };
}

/** All that the yes was for: every argument, the real place, and what held then. */
export function keyOf({ root, standing, level }: Where, args: JsonObject, place: string): string {
  const whole = JSON.stringify(
    ownJsonCopy(Object.entries(args).sort(([one], [other]) => (one < other ? -1 : 1))),
  );
  return JSON.stringify(
    ownJsonCopy([
      createHash("sha256").update(whole).digest("hex"),
      place,
      root,
      standing.trustedFolder,
      level,
    ]),
  );
}

/** Two files that cannot both be there. */
export const clash = (one: Pick<NewFile, "place">, other: Pick<NewFile, "place">): boolean =>
  one.place === other.place ||
  one.place.startsWith(`${other.place}/`) ||
  other.place.startsWith(`${one.place}/`);

/** What the person said about this call on the card of another one of its answer; undefined when it was not on one, or is no longer the same. */
export function saidWithOthers(
  where: Where,
  callId: string,
  args: unknown,
): "yes" | "no" | undefined {
  const { answers } = where;
  // Asked first: whatever it is now, the answer for this call is used up.
  const said = answers.takeAnswerOfFile(callId);
  if (said === undefined) return undefined;
  if (!said.isYes) return "no";
  return newFileOf(where, callId, args)?.key === said.key ? "yes" : undefined;
}

/**
 * The card for the call `callId` and the new files behind it in the same answer. Undefined when there are none: then it is asked about alone.
 * `tool`: the name under which Omega's own tool for whole files is known here. `rows`: the height of the window, where there is one.
 */
export function severalNewFiles(
  where: Where,
  callId: string,
  args: unknown,
  tool: string,
  rows?: number,
): SeveralNewFiles | undefined {
  const { facts } = where.answers;
  // Somebody else's text can have led to them. In a folder that nobody trusts, its own texts are somebody else's too.
  if (facts.hasOutside || !where.standing.trustedFolder) return undefined;
  const reply = facts.replyOf(callId);
  if (new Set(reply.map(({ id }) => id)).size !== reply.length) return undefined;
  const first = newFileOf(where, callId, args);
  if (first === undefined) return undefined;
  const files = [first];
  for (const call of reply.slice(reply.findIndex(({ id }) => id === callId) + 1)) {
    const file =
      files.length < MOST_FILES && call.name === tool
        ? newFileOf(where, call.id, argumentsOf(call))
        : undefined;
    if (file === undefined || files.some((one) => clash(one, file))) break;
    if (
      textTooLongToShow("", undefined, [...files, file].map(({ text }) => text).join("\n")) !==
      undefined
    )
      break;
    files.push(file);
  }
  if (files.length < 2 || (rows !== undefined && rows < ROWS_BESIDES + rowsOfNames(files.length)))
    return undefined;
  return cardOf(where, files);
}

const argumentsOf = (call: ToolCall): unknown => ownField(call, "arguments");
/** Up to so many names stand in one or two rows, more of them one below the other. */
const rowsOfNames = (count: number): number => (count > MOST_FILES_FOR_AN_ENTER ? count : 2);

function cardOf(where: Where, files: readonly NewFile[]): SeveralNewFiles {
  const cards = files.map(({ answer }) => answer.card);
  const folders = [...new Set(cards.flatMap(({ folders: some }) => some ?? []))];
  const beware = [...new Set(cards.flatMap((card) => card.beware ?? []))];
  const alsoOf = cards.find((card) => card.alsoOf !== undefined)?.alsoOf;
  const title = `write ${files.length} new files`;
  // The own card of each would mark its yes, and /undo takes each one back.
  const marksYes =
    files.length <= MOST_FILES_FOR_AN_ENTER &&
    cards.every(({ takesBack }) => takesBack === true) &&
    !files.some(isProgram);
  return {
    files,
    command: title,
    detail: files.map(textOf).join("\n"),
    card: {
      title,
      ...(folders.length === 1 ? { place: folders[0]! } : {}),
      once: files.length === 2 ? "yes, both" : `yes, all ${files.length}`,
      ...editsAnswer(folders),
      beware,
      ...(alsoOf === undefined ? {} : { alsoOf }),
      files: files.map(({ name, text }) => ({ name, lines: countLines(text) })),
      ...(marksYes ? { marksYes: true as const } : {}),
    },
    keep: () => {
      for (const { answer } of files) answer.keep?.();
    },
    answered: (isYes) => {
      for (const { callId, key } of files.slice(1))
        where.answers.answerFile(callId, { key, isYes });
    },
  };
}

/** A file as it stands on the card. Each of its lines begins with a sign, so none of them can pass for the line with a name. */
function textOf({ name, text }: NewFile): string {
  const preview = writeApprovalPreviewWithCount(
    name,
    undefined,
    text,
    Number.POSITIVE_INFINITY,
  ).text;
  return preview.replace(/^@@ new file · /u, () => `@@ new file ${name} · `);
}
