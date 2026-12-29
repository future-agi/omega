/**
 * several-changed-files.ts: files that Omega edits in one answer are one question, as its new files are (several-new-files.ts).
 *
 * A name that changes in four files is one wish. The one card holds the whole change of every file, each under its own name. A yes is
 * for exactly these calls, each once, and for the files as they stood on the card: one that was changed meanwhile is asked about anew.
 *
 * A file has a card of its own whenever an edit of it alone would say more than "this is the change": programs or Omega take orders
 * from it, its path is hidden, a rule asks about it, the edit does not fit it, it holds something that looks like a key, or somebody
 * else's text can have led to the edit.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { applyFileEdits, type JsonObject } from "@omega/core";
import { ownField } from "../own-fields.js";
import {
  editApprovalPreview,
  editRequestsFromArguments,
  textTooLongToShow,
  writeApprovalPreviewWithCount,
} from "./approval-edit-preview.js";
import { editsAnswer } from "./command-yes.js";
import { answerToEdit, type EditAnswer } from "./edit-yes.js";
import { folderForEdits, placeIn, placeOnDisk } from "./looking-commands.js";
import { isReadBeforeYes } from "./read-before-yes.js";
import {
  clash,
  inOneSpelling,
  keyOf,
  type SeveralNewFiles,
  type Where,
} from "./several-new-files.js";
import { hasHiddenApprovalText } from "./terminal-text-sanitizer.js";

/** The same numbers as for new files: more are the next question, and with more than six no Enter alone says yes. */
const MOST_FILES = 12;
const MOST_FILES_FOR_AN_ENTER = 6;
const ROWS_BESIDES = 14;
/** A longer file is asked about alone: each file of the card is read and compared before the first row stands there. */
const MOST_BYTES = 1_000_000;

interface ChangedFile {
  readonly callId: string;
  /** From the open folder, with `/`. */
  readonly name: string;
  readonly place: string;
  readonly key: string;
  readonly answer: EditAnswer;
  /** The change as an edit of this file alone shows it. */
  readonly change: string;
}

/** The text of a plain file of moderate length; undefined for everything else. */
function textNow(file: string): string | undefined {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > MOST_BYTES) return undefined;
    const bytes = readFileSync(file);
    const text = bytes.toString("utf8");
    return Buffer.from(text, "utf8").equals(bytes) ? text : undefined;
  } catch {
    return undefined;
  }
}

/** The call as one of several, or undefined when it needs a card of its own. */
function changedFileOf(where: Where, callId: string, args: unknown): ChangedFile | undefined {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
  const given = args as JsonObject;
  const named = ownField(given, "path");
  if (typeof named !== "string" || named === "" || named.startsWith("~")) return undefined;
  const known = ["path", "edits", "oldString", "newString", "replaceAll"];
  if (Object.keys(given).some((key) => !known.includes(key))) return undefined;
  const root = folderForEdits(where.root)?.root;
  const target = path.resolve(where.root, named);
  const place = placeOnDisk(target);
  const name = root === undefined || place === undefined ? undefined : placeIn(root, place);
  if (place === undefined || name === undefined || name === ".") return undefined;
  // A link in the project has the name of one file and the text of another.
  if (path.relative(root!, target).split(path.sep).join("/") !== name) return undefined;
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
  if (where.asksAlone(given)) return undefined;
  const before = textNow(place);
  const edits = editRequestsFromArguments(given);
  if (before === undefined || edits === undefined) return undefined;
  // Its own card warns of signs in the file that nobody sees.
  if (hasHiddenApprovalText(before.replaceAll("\r\n", "\n"))) return undefined;
  const outcome = applyFileEdits(before, edits);
  if (!outcome.ok || outcome.updated === before) return undefined;
  if (textTooLongToShow(named, before, outcome.updated) !== undefined) return undefined;
  // The card would stand with a masked place in it, or with a sign that nobody sees.
  if ([before, outcome.updated].some((text) => holdsMasked(named, text))) return undefined;
  return {
    callId,
    name,
    place: inOneSpelling(place),
    key: `${keyOf(where, given, place)} ${createHash("sha256").update(before).digest("hex")}`,
    answer,
    change: editApprovalPreview(named, before, given, Number.POSITIVE_INFINITY),
  };
}

const holdsMasked = (name: string, text: string): boolean =>
  writeApprovalPreviewWithCount(name, undefined, text, Number.POSITIVE_INFINITY).maskedSpanCount >
  0;

/** What the person said about this edit on the card of another one of its answer; undefined when it was not on one, or the file or the call is no longer the same. */
export function saidOfChangeWithOthers(
  where: Where,
  callId: string,
  args: unknown,
): "yes" | "no" | undefined {
  // Asked first: whatever it is now, the answer for this call is used up.
  const said = where.answers.takeAnswerOfFile(callId);
  if (said === undefined) return undefined;
  if (!said.isYes) return "no";
  return changedFileOf(where, callId, args)?.key === said.key ? "yes" : undefined;
}

/**
 * The card for the edit `callId` and the edits of other files behind it in the same answer. Undefined when there are none: then it
 * is asked about alone. `tool`: the name under which Omega's own edit tool is known here. `rows`: the height of the window.
 */
export function severalChangedFiles(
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
  const first = changedFileOf(where, callId, args);
  if (first === undefined) return undefined;
  const files = [first];
  for (const call of reply.slice(reply.findIndex(({ id }) => id === callId) + 1)) {
    const file =
      files.length < MOST_FILES && call.name === tool
        ? changedFileOf(where, call.id, ownField(call, "arguments"))
        : undefined;
    if (file === undefined || files.some((one) => clash(one, file))) break;
    if (textTooLongToShow("", undefined, [...files, file].map(textOf).join("\n")) !== undefined)
      break;
    files.push(file);
  }
  const rowsOfNames = files.length > MOST_FILES_FOR_AN_ENTER ? files.length : 2;
  if (files.length < 2 || (rows !== undefined && rows < ROWS_BESIDES + rowsOfNames))
    return undefined;
  return cardOf(where, files);
}

function cardOf(where: Where, files: readonly ChangedFile[]): SeveralNewFiles {
  const cards = files.map(({ answer }) => answer.card);
  const folders = [...new Set(cards.flatMap((card) => card.folders ?? []))];
  const beware = [...new Set(cards.flatMap((card) => card.beware ?? []))];
  const alsoOf = cards.find((card) => card.alsoOf !== undefined)?.alsoOf;
  const title = `edit ${files.length} files`;
  // The own card of each would mark its yes, and /undo takes each one back.
  const marksYes =
    files.length <= MOST_FILES_FOR_AN_ENTER && cards.every(({ takesBack }) => takesBack === true);
  return {
    files: files.map(({ name, change }) => ({ name, text: change })),
    command: title,
    detail: files.map(textOf).join("\n"),
    card: {
      title,
      ...(folders.length === 1 ? { place: folders[0]! } : {}),
      once: files.length === 2 ? "yes, both" : `yes, all ${files.length}`,
      ...editsAnswer(folders),
      beware,
      ...(alsoOf === undefined ? {} : { alsoOf }),
      files: files.map(({ name, change }) => ({ name, lines: changedLines(change) })),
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

/** Rows that go or come. */
const changedLines = (change: string): number =>
  change.split("\n").filter((line) => line.startsWith("+") || line.startsWith("-")).length;

/** A file as it stands on the card. Each row of its change begins with a sign or a blank, so none can pass for the line with a name. */
const textOf = ({ name, change }: Pick<ChangedFile, "name" | "change">): string =>
  `@@ edit ${name} @@\n${change}`;
