/**
 * What an erase leaves of the words typed in the full-screen chat, for its answer: lines of the prompt history that hold erased
 * text, and messages that were not sent. The files are only read here.
 */
import { redactSecretsInText } from "@omega/core";
import { readFileSync, statSync } from "node:fs";
import { ownField, regExpReplace } from "../own-fields.js";
import { lineNumbers } from "./damaged-lines.js";
import { redactSensitiveText } from "./local-diagnostics.js";
import { hasSavedDraft, tuiComposerDraftFilePath } from "./tui/composer-draft-store.js";
import { tuiInputHistoryFilePath } from "./tui/input-history-store.js";

/** A shorter text can be a part of any other, so it is not looked for. */
const MIN_PART = 8;
const MARK = "[redacted]";

/** A text with its secrets marked alike: a saved text and the prompt history each have marks of their own. */
function markedAlike(text: string): string {
  const marked = redactSensitiveText(redactSecretsInText(text));
  return regExpReplace(marked, /\[redacted[^\]]{0,80}\]/giu, MARK).trim();
}

/** Whether enough of a marked text is no mark: any two secrets look the same there. */
function isLong(text: string): boolean {
  return text.split(MARK).join("").trim().length >= MIN_PART;
}

/** Texts by their first {@link MIN_PART} characters, so that none is compared with every other. */
function byStart(texts: readonly string[]): ReadonlyMap<string, readonly string[]> {
  const found = new Map<string, string[]>();
  for (const text of new Set(texts)) {
    const start = text.slice(0, MIN_PART),
      same = found.get(start);
    if (same === undefined) found.set(start, [text]);
    else same.push(text);
  }
  return found;
}

/** The looks at one answer end after this many places: a text of one repeated letter has the same start everywhere. */
const MOST_LOOKS = 20_000_000;

export interface TypedLinesLeft {
  /** Lines that hold a text, or are a part of one. */
  readonly count: number;
  readonly file: string;
  /** Why the file, or a line of it, cannot be read. */
  readonly unread?: string;
  /** The numbers of the damaged lines. */
  readonly damaged?: readonly number[];
  /** The texts were too much to look through, so there can be more lines. */
  readonly isCut?: boolean;
}

/** The texts of all lines, also of those that the chat does not offer any more, and the numbers of the damaged ones: these can hold anything. */
function textsOf(raw: string): {
  readonly texts: readonly string[];
  readonly damaged: readonly number[];
} {
  const texts: string[] = [],
    damaged: number[] = [];
  for (const [index, line] of raw.split("\n").entries()) {
    if (line.trim() === "") continue;
    try {
      const row: unknown = JSON.parse(line),
        text =
          row !== null && typeof row === "object"
            ? ownField(row as { text?: unknown }, "text")
            : undefined;
      if (typeof text === "string") texts.push(text);
      else damaged.push(index + 1);
    } catch {
      damaged.push(index + 1);
    }
  }
  return { texts, damaged };
}

export function typedLinesLeft(
  erased: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): TypedLinesLeft {
  const file = tuiInputHistoryFilePath(env),
    texts = [...new Set(erased.map(markedAlike))].filter(isLong);
  if (texts.length === 0) return { count: 0, file };
  let raw: string;
  try {
    if (!statSync(file).isFile()) return { count: 0, file, unread: "not a file" };
    raw = readFileSync(file, "utf8");
  } catch (error) {
    const { code = "unknown" } = error as NodeJS.ErrnoException;
    return { count: 0, file, ...(code === "ENOENT" ? {} : { unread: code }) };
  }
  const history = textsOf(raw),
    lines = history.texts.map(markedAlike).filter(isLong),
    found = new Set<string>();
  const all = new Set(lines);
  let looks = 0;
  /** Finds the line for each place of `within` where a text of `parts` stands. */
  const lookIn = (
    within: string,
    parts: ReadonlyMap<string, readonly string[]>,
    lineOf: (part: string) => string,
  ): void => {
    for (let at = 0; at + MIN_PART <= within.length; at += 1) {
      looks += 1;
      for (const part of parts.get(within.slice(at, at + MIN_PART)) ?? []) {
        looks += 1;
        if (looks >= MOST_LOOKS || found.size === all.size) return;
        const line = lineOf(part);
        if (found.has(line) || part.length > within.length - at) continue;
        looks += part.length / 64;
        if (within.startsWith(part, at)) found.add(line);
      }
    }
  };
  const ofTexts = byStart(texts),
    ofLines = byStart(lines);
  for (const line of all) lookIn(line, ofTexts, () => line);
  for (const text of texts) lookIn(text, ofLines, (line) => line);
  return {
    count: lines.filter((line) => found.has(line)).length,
    file,
    ...(history.damaged.length > 0 ? { unread: "damaged line", damaged: history.damaged } : {}),
    ...(looks >= MOST_LOOKS && found.size < all.size ? { isCut: true } : {}),
  };
}

/** The files with an unsent message under one of these session names: before a session is open, it is kept under the name alone. */
export function unsentMessagesOf(
  names: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  return [...new Set(names)]
    .filter((name) => hasSavedDraft(name, env))
    .map((name) => tuiComposerDraftFilePath(name, env));
}

export interface TypedWordsLeft {
  readonly lines: TypedLinesLeft;
  /** Lines that name no session and were typed after the erased one began. */
  readonly unclear: number;
  readonly unsent: readonly string[];
}

/** What stays, as parts of the last line of an erase. */
export function typedWordsLeftParts(
  { lines, unclear, unsent }: TypedWordsLeft,
  shown: (file: string) => string,
): string[] {
  const file = shown(lines.file);
  return [
    ...(lines.count > 0
      ? [
          `typed prompts in ${file} that hold erased text (/history prompts in the full-screen chat lists them and removes one)`,
        ]
      : []),
    ...(lines.count === 0 && (unclear > 0 || lines.isCut === true)
      ? [`typed prompts in ${file} that may be from what was erased`]
      : []),
    ...(lines.unread !== undefined
      ? [
          lines.damaged === undefined
            ? `any typed prompts in ${file}, which cannot be read (${lines.unread})`
            : `any typed prompts in ${lineNumbers(lines.damaged)} of ${file}, which ${lines.damaged.length === 1 ? "is" : "are"} damaged and can be deleted there`,
        ]
      : []),
    ...unsent.map(
      (draft) =>
        `an unsent message of a session of this name, maybe of another chat (delete ${shown(draft)})`,
    ),
  ];
}

/** The `--json` fields, by the names that the release before had; none when nothing stays. */
export function typedWordsLeftFields({ lines, unclear, unsent }: TypedWordsLeft): {
  readonly promptsLeft?: number;
  readonly promptsUnclear?: number;
  readonly promptsLeftIn?: string;
  readonly promptsUnread?: string;
  readonly promptsDamagedLines?: number[];
  readonly draftsLeftIn?: string[];
} {
  const isThere = lines.count > 0 || unclear > 0 || lines.isCut === true;
  return {
    ...(lines.count > 0 ? { promptsLeft: lines.count } : {}),
    ...(unclear > 0 ? { promptsUnclear: unclear } : {}),
    ...(isThere || lines.unread !== undefined ? { promptsLeftIn: lines.file } : {}),
    ...(lines.unread !== undefined ? { promptsUnread: lines.unread } : {}),
    ...(lines.damaged !== undefined ? { promptsDamagedLines: [...lines.damaged] } : {}),
    ...(unsent.length > 0 ? { draftsLeftIn: [...unsent] } : {}),
  };
}
