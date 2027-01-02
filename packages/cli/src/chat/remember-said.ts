/**
 * `/remember`, and what a message orders to keep when the model saved nothing itself: a rule becomes a rule (rules.ts), everything else a fact.
 */
import {
  type ChatRules,
  LONGEST_RULE,
  MOST_RULES,
  type Rule,
  type SavedRule,
  saveRule,
} from "./rules.js";
import { RULES_HINT, savedRuleLine } from "./rules-said.js";
import type { Said, SortSaid } from "./sort-said.js";
import { isChatInsideOmega } from "./tool-call-ancestry.js";

/** What was done, in the form that the save of a fact answers in. */
export interface KeptAsRule {
  readonly ok: boolean;
  readonly content: string;
  /** The line that the person reads. */
  readonly line: string;
}

const REASONS = {
  empty: "there was nothing to remember.",
  "inside-omega":
    "this chat was started from inside Omega. Say it in a chat that you opened yourself.",
  "too-long": `one rule has at most ${LONGEST_RULE} characters.`,
  unseen: "it holds signs that nobody can see.",
  "holds-key": "it looks like a key or a password, and Omega keeps none in its memory.",
  "not-kept": "Omega could not write its file of rules. Please try again.",
} as const;
const ROOM = `at most ${MOST_RULES} rules go along with every message, and about 1,500 tokens together.`;

/** Why a rule was not kept, as the end of a sentence. */
export const whyNotSaved = (saved: Exclude<SavedRule, { readonly kind: "saved" }>): string =>
  saved.kind === "full" ? ROOM : REASONS[saved.reason];

export const listOfRules = (rules: readonly Rule[]): string =>
  rules
    .map(
      ({ name, words, project }) =>
        `  [${name}] ${words}${project === undefined ? "" : "  (this project)"}`,
    )
    .join("\n");

/** Keeps `said` as a rule of the given kind. */
export async function keepRuleSaid(
  rules: ChatRules,
  said: string,
  kind: Exclude<Said, "fact">,
): Promise<KeptAsRule> {
  if (kind === "asks-less")
    return {
      ok: false,
      content: said,
      line: "Not saved: how often Omega asks you is set with /permissions, not by a rule.",
    };
  const saved = await saveRule(rules.place, { words: said, everyChat: kind === "every-chat" });
  if (saved.kind === "saved")
    return {
      ok: true,
      content: saved.rule.words,
      line: `${savedRuleLine(saved.rule, saved.isNew)}\n${RULES_HINT}`,
    };
  const line = `Not saved: ${whyNotSaved(saved)}`;
  return {
    ok: false,
    content: said,
    line:
      saved.kind === "full"
        ? `${line} Take one away in /memory first:\n${listOfRules(saved.rules)}`
        : line,
  };
}

/** Keeps `said` as a rule when it is one; undefined for a fact, for a text that is too long for a rule and so stays a fact, and when no model could say. */
export async function keepIfRule(
  rules: ChatRules,
  sort: SortSaid,
  said: string,
): Promise<KeptAsRule | undefined> {
  if (said.replace(/\s+/gu, " ").trim().length > LONGEST_RULE) return undefined;
  const kind = (await sort([said]))?.[0];
  return kind === undefined || kind === "fact" ? undefined : keepRuleSaid(rules, said, kind);
}

/** The line about a saved fact: it says where the fact is used, so nobody takes it for a rule of every chat. */
export const savedFactLine = (fact: string, wasSaved = false, replaced?: readonly string[]): string =>
  `✓ ${wasSaved ? "Already saved" : "Saved"} for this project: ${fact}${/[.!?…。]$/u.test(fact) ? "" : "."}${replaced !== undefined && replaced.length > 0 ? ` Replaced: ${replaced.join("; ")}.` : ""} ${isChatInsideOmega() ? "No chat uses it, because this one was started from inside Omega" : "The chats of this project use it"}; /forget removes it.`;

/** Said when facts became rules, in `/memory` or by the question about old ones. */
export function followedLine({
  now,
  stayed,
  why = [],
}: {
  readonly now: readonly string[];
  readonly stayed: readonly string[];
  readonly why?: readonly string[];
}): string {
  return [
    ...now.map((words) => `✓ Followed in every message from now on: ${words}`),
    ...stayed.map((words) => `Not a rule, it stays as it was: ${words}`),
    ...why.map((reason) => `Why: ${reason}`),
    RULES_HINT,
  ].join("\n");
}

/** Said when a rule was taken away. It may have been a fact before; it is not one again. */
export const ruleGoneLine = ({ words }: Rule): string =>
  `✓ No longer a rule: ${words}\nOmega forgot it. To keep it as a fact of this project: /remember ${words}`;

/** What `/forget <what>` does about rules: `rule <name>` takes that one away; any other text names the rules that it matches, and leaves them. */
export async function forgetAmongRules(
  rules: ChatRules,
  what: string,
): Promise<{ readonly line: string; readonly isDone: boolean } | undefined> {
  const kept = await rules.here();
  const named = /^rule\s+\[?(\d{1,9})\]?$/iu.exec(what.trim())?.[1];
  if (named !== undefined) {
    const rule = kept.find(({ name }) => name === named);
    if (rule === undefined)
      return { line: `No rule here is called ${named}. /memory shows them.`, isDone: true };
    const isGone = await rules.remove(rule.id);
    return {
      line: isGone ? ruleGoneLine(rule) : `Still a rule, it could not be taken away: ${rule.words}`,
      isDone: true,
    };
  }
  const left = rulesMatching(kept, what);
  return left.length === 0
    ? undefined
    : {
        line: `Still ${left.length === 1 ? "a rule" : "rules"}:\n${listOfRules(left)}\n/memory takes one away, and so does /forget rule ${left[0]!.name}.`,
        isDone: false,
      };
}

const wordsIn = (text: string): readonly string[] =>
  text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/** The rules that hold every word of `what`. */
export function rulesMatching(rules: readonly Rule[], what: string): readonly Rule[] {
  const asked = wordsIn(what);
  return asked.length === 0
    ? []
    : rules.filter(({ words }) => asked.every((word) => wordsIn(words).includes(word)));
}

/** The answer of the model's forget tool, with the rules that match and stay: only the person takes a rule away. */
export async function withRulesLeft<Answer extends object>(
  rules: ChatRules | undefined,
  what: unknown,
  answer: Answer,
): Promise<Answer> {
  const left =
    typeof what === "string" && rules !== undefined
      ? rulesMatching(await rules.here().catch(() => []), what)
      : [];
  return left.length === 0
    ? answer
    : {
        ...answer,
        rulesLeft: left.map(({ words }) => words),
        rulesNote:
          "These rules match too and still hold. Do not say they are gone: the user takes a rule away in /memory.",
      };
}
