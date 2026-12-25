import { regExpExec, regExpReplace, regExpTest } from "../own-fields.js";
import { credentialAssignmentIsProse } from "./credential-assignment-context.js";
import {
  credentialValueMustBeHidden,
  hasSecretShape,
  looksLikeSecretValue,
} from "./credential-value.js";

/**
 * Credential values in text that a person approves or is alerted about. The text can be a shell command, so a hidden
 * value ends where the shell ends the word: every command after it stays readable. Between quotes the value goes on to
 * the closing quote, but only when the quotes before it say for certain that one opens there. When that is not certain,
 * the value ends at the first character that could end the word, and what follows is shown.
 */

/** Names of a credential that only count in these words: another `key` or `pass` is an ordinary word. */
export const MORE_NAMES = "(?:encryption|signing|master)[_-]?keys?|db[_-]?pass(?![a-z])";
const NAMED = `[\\w-]*(?:${MORE_NAMES}|api[_-]?keys?|secret|tokens?|passwords?|pass[_-]?phrases?|passwd|pwd|authorization|access[_-]?keys?|private[_-]?keys?|client[_-]?secret|credential)`;
/*
 * Each word is read once, from its first letter on, and only then for what makes it a name. Tried from every part of a word
 * such as `a-b-a-b...`, a long one took seconds.
 */
const ASSIGNMENT = new RegExp(
  `\\b(?<!\\w-*)(?=${NAMED})([\\w-]+)\\\\*["']?[^\\S\\r\\n]*[:=][^\\S\\r\\n]*`,
  "gi",
);
const ARGUMENT = new RegExp(`(?<![\\w-])(?=--?${NAMED})--?[\\w-]+[^\\S\\r\\n]+`, "gi");
const URL_START = /\b[a-z](?<!\b[a-z][a-z0-9+.-]*?\b[a-z])[a-z0-9+.-]*:\/\//gi;
const USERINFO = /[^\s/@:]+:[^\s/@]+@/y;
/** The quotes and backslashes before a value whose own quote is not certain. */
const LEAD = /(?:[\\"']|\$(?=\\*["']))*/y;
/** `${NAME}`. Any other `${...}` can hold quotes that count on their own. */
const PLAIN_PARAMETER = /\$\{[\w@*#?!-]*\}/y;
const OPENING = /\$?\\*["']/y;
const ASSIGNED_VALUE = /[^\s"'`,}{]+/y;
const ARGUMENT_VALUE = /[^\s]+/y;
const EMPTY_ASSIGNMENT = /^=[^\S\r\n]/u;
/** `--password-command '...'`, `TOKEN_CMD="..."`: what is between the quotes is itself run. */
const NAMES_A_COMMAND = /(?:command|cmd|helper|script|program|exec)s?$/i;
/** `--password-stdin` and `--no-token` take no value. */
const TAKES_NO_VALUE = /^--?no-|-stdin$/i;
/** `-c` or `--quiet` after a flag is the next flag, not its value. */
const NEXT_FLAG = /^(?:-[a-z]|--[a-z][\w-]*(?:=.*)?)$/iu;
/** `\?"?  :` and the opening quote of a value, for the value alone. */
const SEPARATOR = /^\\*["']?[^\S\r\n]*[:=][^\S\r\n]*\$?\\*["']?/u;
const UNSURE_VALUE = /(?:[^\s;&|()<>`,{}$]|\$(?!\())+/y;
const UNSURE_ARGUMENT = /(?:[^\s;&|()<>`$]|\$(?!\())+/y;
/** A character that no key without a known shape has. */
const IN_NO_KEY = /[^A-Za-z0-9+/=_.~-]/u;
const BLANK = /\s/u;
const WORD_START_BEFORE = /[\s;&|()]/u;
const BEFORE_A_WORD = /[\s;&|()<>=:,{}[\]]/u;
const QUOTED_WORD_ENDS = /[\s;&|()<>"'`,}{\]:]/u;
const HIDDEN = "[redacted]";
const ENDS_WORD = ";&|()<>`";

interface Span {
  readonly from: number;
  readonly to: number;
  readonly shown: string;
}

const matchAt = (pattern: RegExp, text: string, at: number): string | undefined => {
  pattern.lastIndex = at;
  return regExpExec(pattern, text)?.[0];
};

/** What `pattern`, a run of one kind of character, matches at a place. A run is read once, for every place in it. */
function runsOf(pattern: RegExp, text: string): (at: number) => string | undefined {
  let from = 0;
  let to = 0;
  return (at) => {
    if (at < from || at >= to) {
      const run = matchAt(pattern, text, at);
      if (run === undefined) return undefined;
      from = at;
      to = at + run.length;
    }
    return text.slice(at, to);
  };
}

/**
 * Which quotes are open at a place in `text`, outermost first. Text between quotes can be a command itself
 * (`bash -c '...'`), so quotes inside quotes are followed too, through their backslashes. `unsure` once something was
 * read that this does not follow: a command substitution, a here-document, a comment, `$'...'`. What is only a doubt
 * about the text between two outer quotes is over when the outer one closes. Windows shells read `'` and `\"` in
 * their own ways, so both leave it unsure there.
 */
class OpenQuotes {
  readonly open: string[] = [];
  private lost = false;
  private lostInside = false;
  private at = 0;
  constructor(
    private readonly text: string,
    readonly posix: boolean,
    from?: OpenQuotes,
  ) {
    if (from === undefined) return;
    this.open.push(...from.open);
    this.lost = from.lost;
    this.lostInside = from.lostInside;
    this.at = from.at;
  }

  /** No quote can be trusted any more, not only those inside the outer one. */
  get isLost(): boolean {
    return this.lost;
  }

  get unsure(): boolean {
    return this.lost || this.lostInside;
  }

  /** From here on no quote can be trusted. */
  lose(): void {
    this.lost = true;
  }

  private doubt(): void {
    if (this.open.length === 0) this.lost = true;
    else this.lostInside = true;
  }

  /** Reads on to `end`. */
  readTo(end: number): void {
    while (this.at < end) this.at = this.read(this.at);
  }

  /** Reads the quote, the run of backslashes or the character at `at`; returns where the next begins. */
  read(at: number): number {
    const { text } = this;
    let quote = at;
    while (text[quote] === "\\") quote += 1;
    const character = text[quote];
    this.at = quote + 1;
    if (character === "'" || character === '"') {
      const joined =
        this.open.length === 0 && at > 0 && !regExpTest(BEFORE_A_WORD, text[at - 1] ?? "");
      if (!this.posix && (character === "'" || quote > at)) this.lose();
      if (quote > 0 && text[quote - 1] === "$") this.doubt();
      const depth = this.open.length;
      this.quote(quote - at, character);
      // A card is drawn from text this file has been over. The opening quote is gone there, and this one closed it, unless it closes another one here.
      if (this.open.length >= depth && text.startsWith(HIDDEN, at - HIDDEN.length)) this.lose();
      // `'a'\''b'`: what stands between these quotes goes on from an earlier piece, so its own quotes are not certain.
      if (joined && this.open.length > 0) this.doubt();
      return this.at;
    }
    if (quote > at) return (this.at = quote);
    if (this.substitutionAt(at) || this.expansionAt(at)) {
      // A command inside double quotes has quotes of its own; between single quotes it is only text.
      if (this.open[0] === "'") this.doubt();
      else this.lose();
    } else if (character === "<" && text[at + 1] === "<") this.doubt();
    else if (character === "#" && (at === 0 || regExpTest(WORD_START_BEFORE, text[at - 1] ?? "")))
      this.doubt();
    return this.at;
  }

  /** Whether the shell runs a command written at `at`: `$(` and a backtick do, except between single quotes. */
  substitutionAt(at: number): boolean {
    if (this.open.length === 1 && this.open[0] === "'" && !this.unsure) return false;
    return this.text[at] === "`" || (this.text[at] === "$" && this.text[at + 1] === "(");
  }

  /** `${x:-"a"}`: quotes in there open and close on their own. */
  private expansionAt(at: number): boolean {
    return (
      this.text[at] === "$" &&
      this.text[at + 1] === "{" &&
      matchAt(PLAIN_PARAMETER, this.text, at) === undefined
    );
  }

  private quote(backslashes: number, character: string): void {
    let left = backslashes;
    for (let level = 0; level < this.open.length; level += 1) {
      const isDouble = this.open[level] === '"';
      if (this.open[level] === character && (!isDouble || left % 2 === 0)) {
        this.open.length = level;
        if (level === 0) this.lostInside = false;
        return;
      }
      if (isDouble) left = character === '"' ? (left - 1) / 2 : Math.floor(left / 2) + (left % 2);
    }
    if (left % 2 === 0) this.open.push(character);
  }
}

interface Value {
  /** After its opening quote. */
  readonly from: number;
  /** Looks for its end, which not every caller needs: a long word that holds many names would be read again for each. */
  readonly end: () => ValueEnd;
}

interface ValueEnd {
  readonly to: number;
  /** Its quotes are not certain: they stay in the text, so that it can be read again. */
  readonly unsure: boolean;
}

/** The value that starts at `start`. */
function valueAt(text: string, start: number, before: OpenQuotes, isArgument: boolean): Value {
  const opening = matchAt(OPENING, text, start) ?? "";
  let from = start + opening.length;
  const quotes = new OpenQuotes(text, before.posix, before);
  const depth = quotes.open.length;
  quotes.readTo(from);
  if (opening.startsWith("$")) quotes.lose();
  if (opening !== "" && !quotes.unsure && quotes.open.length === depth + 1) {
    const { end, next } = quotedPiece(text, from, quotes, isArgument);
    if (next !== undefined)
      return { from, end: () => ({ to: wordEnd(text, next, quotes, isArgument), unsure: false }) };
    if (end !== undefined) return { from, end: () => ({ to: end, unsure: false }) };
    before.lose(); // a quote that never closes: the count before it cannot be trusted either
    quotes.lose();
  }
  if (quotes.open.length < depth) quotes.lose(); // it closed the quote around the assignment: the value can go on in a new one
  const { unsure } = quotes;
  if (unsure) from = start + (matchAt(LEAD, text, start)?.length ?? 0);
  return {
    from,
    end: () => ({
      to: wordEnd(text, from, quotes, isArgument),
      unsure: unsure || quotes.isLost,
    }),
  };
}

/** One piece of a value: where the value ends, or where its next piece starts. */
interface Piece {
  readonly end?: number;
  readonly next?: number;
}

/**
 * Where the word that goes on at `from` ends, piece by piece: `a"b"c` has three. Quotes of a piece that do not close are left
 * outside the word. For a caller to whom only an end before `within` counts, which is neither a quote nor a backslash, the word
 * is read no further: any end from there on is as good as the true one.
 */
function wordEnd(
  text: string,
  from: number,
  quotes: OpenQuotes,
  isArgument: boolean,
  within = text.length,
): number {
  let at = from;
  let lastWord = from;
  for (let isQuoted = false; ; isQuoted = !isQuoted) {
    const piece: Piece = isQuoted
      ? quotedPiece(text, at, quotes, isArgument)
      : wordPiece(text, at, quotes, isArgument, within);
    if (piece.next === undefined) return piece.end ?? lastWord;
    if (!isQuoted) lastWord = piece.end ?? lastWord;
    at = piece.next;
  }
}

/** A piece between quotes. No end and no next when they do not close. */
function quotedPiece(text: string, from: number, quotes: OpenQuotes, isArgument: boolean): Piece {
  const depth = quotes.open.length;
  let at = from;
  while (at < text.length) {
    if (quotes.substitutionAt(at)) return { end: at };
    const next = quotes.read(at);
    if (!quotes.posix && quotes.unsure) return { end: at };
    if (quotes.open.length < depth - 1) return { end: at }; // the quotes around it closed first
    if (quotes.open.length === depth - 1) {
      const after = text[next];
      if (after !== undefined && !regExpTest(QUOTED_WORD_ENDS, after)) return { next };
      return { end: isArgument ? next : at };
    }
    at = next;
  }
  return {};
}

/** The end when the quotes are not certain: a run without a blank or a separator holds no other command. Quotes at its end stay. */
function unsureEnd(
  text: string,
  from: number,
  at: number,
  isArgument: boolean,
  within: number,
): number {
  const read = text.slice(0, within + 1);
  const run = matchAt(isArgument ? UNSURE_ARGUMENT : UNSURE_VALUE, read, at) ?? "";
  let to = at + run.length;
  while (to > from && (text[to - 1] === "'" || text[to - 1] === '"' || text[to - 1] === "\\"))
    to -= 1;
  return to;
}

/** A piece without quotes around it. When a quoted piece follows, `end` is where that one's quote stands. */
function wordPiece(
  text: string,
  from: number,
  quotes: OpenQuotes,
  isArgument: boolean,
  within: number,
): Piece {
  let at = from;
  while (at < within) {
    const character = text[at] ?? "";
    let next = at;
    while (text[next] === "\\") next += 1;
    if (text[next] === "'" || text[next] === '"') {
      const depth = quotes.open.length;
      if (text[next - 1] === "$") quotes.lose();
      if (quotes.unsure) return { end: unsureEnd(text, from, at, isArgument, within) };
      const inside = quotes.read(at);
      if (quotes.isLost) return { end: unsureEnd(text, from, at, isArgument, within) };
      if (quotes.open.length === depth) {
        at = inside;
        continue;
      } // an escaped quote is a character of the word
      return quotes.open.length > depth ? { end: at, next: inside } : { end: at };
    }
    if (next > at) {
      // An escaped separator belongs to the word, where nothing but a POSIX shell can read it.
      const escapes =
        (next - at) % 2 === 1 &&
        next < text.length &&
        !quotes.unsure &&
        quotes.open.length === 0 &&
        quotes.posix;
      at = escapes ? next + 1 : next;
      continue;
    }
    if (regExpTest(BLANK, character) || ENDS_WORD.includes(character)) return { end: at };
    if (character === "$" && text[at + 1] === "(") return { end: at };
    if (!isArgument && (character === "," || character === "{" || character === "}"))
      return { end: at };
    at += 1;
  }
  return { end: at };
}

/** A named value as it stands in the text, for a caller that lets some of them stay. */
export interface NamedValue {
  readonly name: string;
  readonly value: string;
  readonly isQuoted: boolean;
  readonly isArgument: boolean;
  /** The line before the name, between the name and the value, and after the value. */
  readonly before: string;
  readonly between: string;
  readonly after: string;
}

/**
 * Whether the rest of a word looks like a key, asked from name to name in it (`a_cmd=b_cmd=...`). Once a rest is no key, for
 * want of a digit or a capital or for a character that no key has, no shorter rest up to there is one, unless by its shape.
 */
function keysInWords(): (at: number, rest: string) => boolean {
  let noneUpTo = -1;
  return (at, rest) => {
    if (at <= noneUpTo) return hasSecretShape(rest);
    if (looksLikeSecretValue(rest)) return true;
    noneUpTo = at + (regExpExec(IN_NO_KEY, rest)?.index ?? rest.length);
    return false;
  };
}

interface Line {
  readonly start: number;
  readonly end: number;
}

/** The line that a place stands in. A line is looked for once, for every place in it. */
function linesOf(text: string): (at: number) => Line {
  let line: Line = { start: 0, end: -1 };
  return (at) => {
    if (at < line.start || at > line.end) {
      const end = text.indexOf("\n", at);
      line = { start: text.lastIndexOf("\n", at - 1) + 1, end: end === -1 ? text.length : end };
    }
    return line;
  };
}

function namedValues(
  text: string,
  posix: boolean,
  isArgument: boolean,
  stays: (found: NamedValue) => boolean,
): Span[] {
  const spans: Span[] = [];
  const quotes = new OpenQuotes(text, posix);
  const head = isArgument ? ARGUMENT : ASSIGNMENT;
  const runAt = runsOf(isArgument ? ARGUMENT_VALUE : ASSIGNED_VALUE, text);
  const lineAt = linesOf(text);
  const isKeyAt = keysInWords();
  for (let next = 0; ; ) {
    head.lastIndex = next;
    const found = regExpExec(head, text);
    if (found === null) return spans;
    const start = found.index + found[0].length;
    const nameEnd = found.index + (found[1]?.length ?? found[0].length);
    quotes.readTo(start);
    const { from, end } = valueAt(text, start, quotes, isArgument);
    const wholeFrom = isArgument ? start : from;
    const whole = runAt(wholeFrom);
    if (
      whole !== undefined &&
      regExpTest(NAMES_A_COMMAND, found[1] ?? found[0].trimEnd()) &&
      !isKeyAt(wholeFrom, whole)
    ) {
      next = start;
      continue;
    }
    const { to, unsure } = end();
    if (
      isArgument &&
      whole !== undefined &&
      (regExpTest(TAKES_NO_VALUE, found[0].trimEnd()) ||
        regExpTest(NEXT_FLAG, text.slice(start, to))) &&
      !looksLikeSecretValue(whole)
    ) {
      next = start;
      continue;
    }
    next = Math.max(start, from, to);
    if (whole === undefined || to <= from) continue;
    const separatorAndValue = text.slice(isArgument ? start : nameEnd, to);
    // OCI/Docker image refs precede the repo segment with `/` and attach a tag/digest with `:`.
    if (!isArgument && text[found.index - 1] === "/" && separatorAndValue.startsWith(":")) continue;
    const value = isArgument ? separatorAndValue : regExpReplace(separatorAndValue, SEPARATOR, "");
    if (!credentialValueMustBeHidden(whole) || !credentialValueMustBeHidden(value)) continue;
    // `NAME= command` sets nothing and runs the command.
    if (
      !isArgument &&
      regExpTest(EMPTY_ASSIGNMENT, separatorAndValue) &&
      !looksLikeSecretValue(value)
    ) {
      next = start;
      continue;
    }
    const reads = (end: number): boolean =>
      credentialAssignmentIsProse({
        before: text.slice(Math.max(0, found.index - 80), found.index),
        separatorAndValue: text.slice(nameEnd, end),
        after: text.slice(end, end + 80),
      });
    const escape = value.indexOf("\\", 1); // a sentence has no escapes
    const prose = !isArgument && reads(to) && (escape === -1 || reads(to - value.length + escape));
    if (prose && !looksLikeSecretValue(value)) continue;
    const between = text.slice(nameEnd, from);
    if (
      stays({
        name: isArgument ? found[0].trim() : (found[1] ?? ""),
        value: text.slice(from, to),
        isQuoted: /["'`]/u.test(between.replace(/^\\*["']/u, "")),
        isArgument,
        between,
        before: text.slice(lineAt(found.index).start, found.index),
        after: text.slice(to, lineAt(to).end),
      })
    )
      continue;
    if (unsure) spans.push({ from, to, shown: HIDDEN });
    else
      spans.push({
        from: isArgument ? start : nameEnd,
        to,
        shown: isArgument ? HIDDEN : `=${HIDDEN}`,
      });
  }
}

/** `user:password` in a URL. */
function userinfo(text: string, posix: boolean): Span[] {
  const spans: Span[] = [];
  const quotes = new OpenQuotes(text, posix);
  for (let next = 0; ; ) {
    URL_START.lastIndex = next;
    const found = regExpExec(URL_START, text);
    if (found === null) return spans;
    const from = found.index + found[0].length;
    next = from;
    const whole = matchAt(USERINFO, text, from);
    if (whole === undefined) continue;
    quotes.readTo(from);
    const sign = from + whole.length - 1; // the `@`
    const to = Math.min(sign, wordEnd(text, from, new OpenQuotes(text, posix, quotes), true, sign));
    if (to > from + whole.indexOf(":") + 1) spans.push({ from, to, shown: HIDDEN });
  }
}

/** `text` with the value of every named credential and every URL password hidden, and nothing else. */
export function hideCredentialValues(
  text: string,
  platform: NodeJS.Platform = process.platform,
  stays: (found: NamedValue) => boolean = () => false,
): string {
  const posix = platform !== "win32";
  const spans = [
    ...namedValues(text, posix, false, stays),
    ...namedValues(text, posix, true, stays),
    ...userinfo(text, posix),
  ].sort((a, b) => a.from - b.from || b.to - a.to);
  let out = "";
  let kept = 0;
  for (const span of spans) {
    if (span.from >= kept) out += `${text.slice(kept, span.from)}${span.shown}`;
    kept = Math.max(kept, span.to);
  }
  return out + text.slice(kept);
}
