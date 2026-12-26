/**
 * A step in the words of a person, for the rows above the input and for the row that stays: `looking through src`,
 * `searched for "refund" and "total"`, `looked at the changes`. No option and no name of an argument stands in them.
 */
import type { CommandWords } from "./command-words.js";
import { STEP_WORDS, endedWord, isWebSearch, type StepKind, type StepState } from "./step-words.js";

export interface NamedStep {
  readonly kind: StepKind;
  readonly about: string;
  readonly command?: CommandWords | undefined;
}

/** The word and what follows it: `searched`, `for "refund" in src`. */
export function stepPhrase(
  step: NamedStep,
  state: StepState,
): readonly [word: string, name: string] {
  if (state === "notRun") return [endedWord(step.kind, state), nameAsTyped(step)];
  if (state === "cut") return [endedWord(step.kind, state), stepName(step)];
  const isNow = state === "running" || (state === "failed" && step.kind !== "run");
  if (step.command?.looksAt !== undefined)
    return [state === "running" ? "looking at" : "looked at", step.command.looksAt];
  if (step.kind === "list") return [isNow ? "looking through" : "looked through", step.about];
  const word = STEP_WORDS[step.kind][isNow ? "now" : "past"];
  if (step.kind === "answer") return [word, isNow ? step.about.split(",")[0]! : step.about];
  return [word, step.kind === "search" ? searched(step.about) : stepName(step)];
}

/** What did not run: a short command with its options, because the person may type it. */
export function nameAsTyped(step: NamedStep): string {
  return step.command?.line ?? stepName(step);
}

/** What a step is, where no word of its kind stands in front of it: `npm test`, `a search for "refund"`. */
export function stepName({ kind, about, command }: NamedStep): string {
  if (command !== undefined) return command.name;
  if (kind === "search")
    return `a search ${searched(about).replace(/^the (?=files)/u, "in the ")}`.replace(
      "a search the web",
      "a search on the web",
    );
  if (kind === "list") return `a look through ${about}`;
  return kind === "use" ? toolWords(about.replace(/ · \w+=.*$/su, "")) : about;
}

/** `Mcp Linear Get Issue` is `Linear get issue`. */
function toolWords(name: string): string {
  const [first = "", ...more] = name.replace(/^Mcp (?=\S)/u, "").split(" ");
  return name.startsWith("Mcp ")
    ? [first, ...more.map((word) => word.toLowerCase())].join(" ")
    : name;
}

/** `for "refund" and "total" in src`, `the web for "laptops"`, `the files`. */
function searched(about: string): string {
  if (isWebSearch(about)) {
    const words = about.slice("the web for ".length);
    return words === "" ? "the web" : `the web for "${words}"`;
  }
  const place = / in ([\w./@~-]{1,200})$/u.exec(about);
  const where = place === null || /^\.?\/?$/u.test(place[1]!) ? "" : ` in ${place[1]!}`;
  const words = wordsOfPattern(place === null ? about : about.slice(0, place.index));
  return words.length === 0 ? `the files${where}` : `for ${listed(words)}${where}`;
}

/** A pattern is written for a program: `\\bfoo\\(|bar.*` looks for "foo" and "bar". */
function wordsOfPattern(pattern: string): readonly string[] {
  if (pattern === "files" || /^\w+=/u.test(pattern)) return [];
  const words = pattern
    .split(/(?<!\\)\|/u)
    .map((part) =>
      part
        .replace(/\\[bBAzZ]|\(\?[:=!<]+|\\[swdSWD][*+?]?|\.[*+]\??/gu, " ")
        .replace(/^\^|\$$/gu, "")
        .replace(/\\(.)/gu, "$1")
        .replace(/\s+/gu, " ")
        .replace(/^[()[\]\s]+|[([\s]+$/gu, ""),
    )
    .filter((part) => /[\p{L}\p{N}]/u.test(part));
  return [...new Set(words)];
}

/** Two are named, more are counted. */
function listed(words: readonly string[]): string {
  const quoted = words.map((word) => `"${word}"`);
  if (quoted.length <= 2) return quoted.join(" and ");
  return `${quoted.slice(0, 2).join(", ")} and ${quoted.length - 2} more`;
}
