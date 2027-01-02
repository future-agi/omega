import { redactSecretsInText } from "@omega/core";
import { SECRET_AND_PII_DETECTORS } from "@omega/memory/guards";
import { cutForDisplay, maskForDisplay } from "../display-cut.js";
import { regExpExec, regExpMatchAll, regExpReplace, regExpTester } from "../own-fields.js";
import { neverLess } from "./never-less.js";
import {
  redactApprovalVisibleText,
  redactVisibleCredentialAndPathText,
} from "./sensitive-text-redaction.js";
import { truncateText } from "./utils.js";

/** What ends a word of a command line without a space; also a line break as JSON writes it. */
const OPERATOR = /[;|&<>`]|\$\(|\\[nr]/gu;
const NEXT_OPERATOR = /[;|&<>`]|\$\(|\\[nr]/gu;
const hasOperator = regExpTester(/[;|&<>`]|\$\(|\\[nr]/u);
const BEFORE_QUOTE = /^[^"']*/u;
/** What ends a command, or a line. */
const COMMAND_END = /[;|&<>`\r\n]|\$\(|\\[nr]/gu;
/** An option that asks for a secret, with a whole word behind it: hidden to its end in every version, a sign in it or not. */
const OPTION_WORD =
  /^(--?(?:[a-z]+[-_])*(?:passwords?|passwd|passphrase|api[-_]?key|token)[ \t]+["']?)(?![-$<{.~/]|[\d.]+(?:["']|$)|[\w.-]+=[^="'])(?=[^"']*\d)[^"']{6,}/iu;
const QUOTES = /^\\?["']|\\?["']$/gu;
const isNoStandIn = regExpTester(/[\s"'&]|\[redacted/iu);
/** A word, with the option in front of it that asks for a secret. */
const WORD = /(--?[\w-]*(?:passw|passphrase|token|key|secret)[\w-]*[ \t]+)?\S+/giu;

/**
 * `text` with its secrets masked, by the function that every other output uses. A command line keeps what stands behind a
 * value without a space, `TOKEN=a;next`: there the value ends, unless it is in quotes, in an address or behind an option.
 * The command of a step (`isCommand`) keeps it in quotes as well, as on a card.
 */
export function withoutSecretsInText(text: string, isCommand = false): string {
  const options = isCommand ? ON_CARD : undefined;
  if (!hasOperator(text)) return redactSecretsInText(text, options);
  // A space that the text does not have marks each such end for the rules, and goes again.
  let gap = "\v";
  while (text.includes(gap)) gap += "\v";
  // A word does not go over the end of its line, so a line without such an end stays as it is: long output has many of them.
  let marked = "";
  let done = 0;
  for (let at = nextOperator(text, 0); at >= 0; at = nextOperator(text, done)) {
    const line = text.lastIndexOf("\n", at) + 1;
    const end = text.indexOf("\n", at);
    const next = end < 0 ? text.length : end;
    marked += text.slice(done, line) + withEndsMarked(text.slice(line, next), gap);
    done = next;
  }
  return redactSecretsInText(marked + text.slice(done), options).replaceAll(gap, "");
}

function nextOperator(text: string, from: number): number {
  NEXT_OPERATOR.lastIndex = from;
  const found = regExpExec(NEXT_OPERATOR, text);
  NEXT_OPERATOR.lastIndex = 0;
  return found === null ? -1 : found.index;
}

/** One line of a text, with `gap` in front of each end that stands without a space. */
function withEndsMarked(line: string, gap: string): string {
  return regExpReplace(line, WORD, (word: string, option: string | undefined) => {
    if (!hasOperator(word)) return word;
    if (option !== undefined) return regExpReplace(word, OPTION_WORD, "$1[redacted]");
    if (word.includes("://")) return word;
    const unquoted = regExpExec(BEFORE_QUOTE, word)![0];
    return (
      regExpReplace(unquoted, OPERATOR, (end: string) => gap + end) + word.slice(unquoted.length)
    );
  });
}

/** Paths stand as they are for a person. "masked": a log, a report or another computer gets `~` for a home folder and a mark for a folder of keys. */
export type PathsAre = "shown" | "masked";

/**
 * `value` as a person sees it in the full screen: its secrets are masked and its paths stay. With `~` for `/home/operator` a
 * command reads, and runs, as another one. The keys that this program holds are masked by the caller.
 */
export function withoutShownSecrets(
  value: string,
  paths: PathsAre = "shown",
  isCommand = false,
): string {
  if (isCommand || value.length < SHORTEST_KEPT || value.length > LONGEST_KEPT)
    return maskShown(value, paths, isCommand);
  const kept = shownBefore[paths];
  const before = kept.get(value);
  if (before !== undefined) return before;
  const shown = maskShown(value, paths, false);
  // A text that is asked for again is asked for soon: evict oldest entries to stay within count & char budgets.
  const entryChars = value.length + shown.length;
  while (
    kept.size > 0 &&
    (kept.size >= MOST_KEPT || shownBeforeChars[paths] + entryChars > MOST_KEPT_CHARS)
  ) {
    const oldestKey = kept.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestVal = kept.get(oldestKey);
    kept.delete(oldestKey);
    shownBeforeChars[paths] = Math.max(
      0,
      shownBeforeChars[paths] - oldestKey.length - (oldestVal?.length ?? 0),
    );
  }
  if (entryChars <= MOST_KEPT_CHARS) {
    kept.set(value, shown);
    shownBeforeChars[paths] += entryChars;
  }
  return shown;
}

/**
 * The last texts that were masked, with their answers: one result of a tool goes through here about four times in a row (its
 * card, its preview, its whole text). The answer depends on the text and nothing else; the keys that this program holds can
 * change, so the caller masks them each time.
 */
const shownBefore: Readonly<Record<PathsAre, Map<string, string>>> = {
  shown: new Map(),
  masked: new Map(),
};
const shownBeforeChars: Record<PathsAre, number> = { shown: 0, masked: 0 };
const MOST_KEPT = 16;
const MOST_KEPT_CHARS = 256_000;
const SHORTEST_KEPT = 24;
const LONGEST_KEPT = 64_000;

function maskShown(value: string, paths: PathsAre, isCommand: boolean): string {
  const mask = paths === "masked" ? redactVisibleCredentialAndPathText : redactApprovalVisibleText;
  const plain = withoutSecretsInText(mask(value, isStandIn), isCommand);
  if (isCommand || !mayHoldQuoted(value)) return plain;
  // `@omega/core` finds the end of a secret in quotes only while the quotes stand, so here it goes first.
  const whole = mask(withoutSecretsInText(value), (found) => isMark(found) || isStandIn(found));
  return neverLess(value, plain, whole, (line) => maskShown(line, paths, false));
}
/** A secret's name as a variable or an option, right in front of a value. */
const mayHoldQuoted = regExpTester(
  /(?:PASS\w*|[Pp]ass[Pp]hrase|PWD|SECRET|TOKEN|KEY|CREDENTIALS?)\d?=(?!=)|(?<![\w-])--?[a-z_-]*(?:passw\w*|passphrase|key|secret|token)[ \t=]/u,
);
const isMark = regExpTester(/^["']?\[redacted[^\]\s]*\]["']?$/iu);

/** How much more of a long text is looked through than is kept of it. */
const LOOKED_THROUGH = 4_000;

/** As much of `text` as is looked through for its first `max` signs, without the word that would be read in part only. */
function lookedThrough(text: string, max: number): string {
  if (text.length <= max + LOOKED_THROUGH) return text;
  const end = Math.max(...[" ", "\n"].map((sign) => text.lastIndexOf(sign, max + LOOKED_THROUGH)));
  return text.slice(0, end > max ? end : max + LOOKED_THROUGH);
}

/**
 * One line of at most `max` signs, with `…` where a sign of `line` is missing. Its secrets are masked BEFORE it is cut: the piece
 * that a cut leaves of a key is no key any more for whoever masks the line later, for the screen or for a file.
 */
export function shortWithoutSecrets(line: string, max: number): string {
  if (line.length <= max) return line;
  const read = lookedThrough(line, max);
  const shown = withoutShownSecrets(read);
  if (shown.length <= max && read === line) return shown;
  // A saved key can have no form that is known: the cut looks for those.
  return shown.length < max ? `${shown}…` : cutForDisplay(shown, max - 1, "…");
}

/** The first `max` signs of a text that is kept, without a mark of the cut. Its secrets are masked before it in the same way. */
export function beginningWithoutSecrets(text: string, max: number): string {
  return text.length <= max ? text : withoutShownSecrets(lookedThrough(text, max)).slice(0, max);
}

const SECRETS = SECRET_AND_PII_DETECTORS.filter((one) => one.class === "secret");

/**
 * The first `max` signs of a text that Omega keeps or sends on, and `mark` where it was cut. Nothing in it changes, for it can be
 * code, but no key is divided: the cut stands in front of it. A whole key is masked by whoever writes or sends the text.
 */
export function cutBeforeKey(text: string, max: number, mark = "…"): string {
  if (text.length <= max) return text;
  // A saved key can have no form that is known: it is masked here, wherever it stands.
  const read = maskForDisplay(lookedThrough(text, max));
  if (read.length <= max) return `${read}${mark}`;
  let end = max;
  const spans = SECRETS.flatMap((one) => [...one.scan(read)].map(({ span }) => span));
  for (const span of spans.sort((one, other) => (other?.start ?? 0) - (one?.start ?? 0)))
    if (span !== undefined && span.start < end && span.end > end) end = span.start;
  return `${truncateText(read, end).slice(0, -1)}${mark}`;
}

/** The end of `line` in at most `max` signs, without secrets in the same way: `…/notes/todo.txt`. */
export function shortEndWithoutSecrets(line: string, max: number): string {
  return line.length <= max
    ? line
    : withoutShownSecrets(line.slice(-(max + LOOKED_THROUGH))).slice(-max);
}

/**
 * `value` as it stands on a card that a person answers: its secrets are masked, its paths stay. No mask goes over the end of
 * a command, in quotes or not: a card shows a character of a password rather than hide a command.
 */
export function withoutSecretsOnCard(value: string): string {
  const ends = [0, ...regExpMatchAll(value, COMMAND_END).map(({ index }) => index), value.length];
  let shown = "";
  for (let at = 1; at < ends.length; at += 1)
    shown += redactSecretsInText(
      redactApprovalVisibleText(value.slice(ends[at - 1], ends[at]), isStandIn),
      ON_CARD,
    );
  return shown;
}

/**
 * Whether `value`, found behind a secret's name, only stands for it, such as `$MY_TOKEN` or `string`: `@omega/core` decides.
 * A mark of an earlier rule is no stand-in here: the chat writes them all as `[redacted]`.
 */
function isStandIn(value: string): boolean {
  const named = `password=${regExpReplace(value, QUOTES, "")}`;
  return !isNoStandIn(named) && redactSecretsInText(named) === named;
}

/** For `@omega/core`, which reads it as it stands: what is stuck to a hidden key stays, such as the folder of `$HOME/Documents/$KEY`. */
const ON_CARD = { values: [], onCard: true };
