import { redactSecretsInText } from "@omega/core";
import { regExpExec, regExpMatchAll, regExpReplace, regExpTester } from "../own-fields.js";
import {
  redactApprovalVisibleText,
  redactShownText,
  redactVisibleCredentialAndPathText,
  secretCutsOnCard,
} from "./sensitive-text-redaction.js";

/** What ends a word of a command line without a space; also a line break as JSON writes it. */
const OPERATOR = /[;|&<>`]|\$\(|\\[nr]/gu;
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
 */
export function withoutSecretsInText(text: string): string {
  if (!hasOperator(text)) return redactSecretsInText(text);
  // A space that the text does not have marks each such end for the rules, and goes again.
  let gap = "\v";
  while (text.includes(gap)) gap += "\v";
  const marked = regExpReplace(text, WORD, (word: string, option: string | undefined) => {
    if (option !== undefined)
      return hasOperator(word) ? regExpReplace(word, OPTION_WORD, "$1[redacted]") : word;
    if (word.includes("://")) return word;
    const unquoted = regExpExec(BEFORE_QUOTE, word)![0];
    return (
      regExpReplace(unquoted, OPERATOR, (end: string) => gap + end) + word.slice(unquoted.length)
    );
  });
  return redactSecretsInText(marked).replaceAll(gap, "");
}

/** Paths stand as they are for a person. "masked": a log, a report or another computer gets `~` for a home folder and a mark for a folder of keys. */
export type PathsAre = "shown" | "masked";

/**
 * `value` as a person sees it in the full screen: its secrets are masked and its paths stay. With `~` for `/home/operator` a
 * command reads, and runs, as another one. The keys that this program holds are masked by the caller.
 */
export function withoutShownSecrets(value: string, paths: PathsAre = "shown"): string {
  return withoutSecretsInText(
    paths === "masked"
      ? redactVisibleCredentialAndPathText(value, isStandIn)
      : redactShownText(value, isStandIn),
  );
}

/**
 * `value` as it stands on a card that a person answers: its secrets are masked, its paths stay. No mask goes over the end of
 * a command, in quotes or not, and none hides a value that the command runs: a card shows a character of a password rather
 * than hide a command.
 */
export function withoutSecretsOnCard(value: string): string {
  const inner = [
    ...regExpMatchAll(value, COMMAND_END).map(({ index }) => index),
    ...secretCutsOnCard(value),
  ];
  const ends = [0, ...inner.sort((a, b) => a - b), value.length];
  let shown = "";
  for (let at = 1; at < ends.length; at += 1)
    shown += redactSecretsInText(
      redactApprovalVisibleText(value.slice(ends[at - 1], ends[at]), isStandIn),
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
