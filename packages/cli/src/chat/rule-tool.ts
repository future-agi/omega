/**
 * The part of the save tool that keeps rules (rules.ts). The model says whether something is a fact or a rule, in any language, and for where; no list
 * of words does. What is saved is cut out of the person's own message (typed-rule.ts), or stood on a card that they said yes to.
 */
import type { JsonObject } from "@omega/core";
import { ownField } from "../own-fields.js";
import { namesUntyped } from "./named-in-fact.js";
import { placedRule } from "./rule-place.js";
import { asksBeforeChanges, placesNamed } from "./rule-places.js";
import {
  LONGEST_RULE,
  MOST_RULES,
  type Rule,
  type RulePlace,
  ruleNamed,
  rulesHere,
  saveRule,
} from "./rules.js";
import { ASKING_IS_SET, LINE_FOR_THE_PERSON, type NeedsYes, savedRuleLine } from "./rules-said.js";
import { holdsUnseen, type Judged, judgeTyped, sameLetters } from "./typed-rule.js";

export interface ToolRules {
  readonly place: RulePlace;
  readonly typedNow: () => string | undefined;
  /** All that the person typed in this chat; without it no fact is asked about here. */
  readonly typedHere?: () => string;
  /** Where a pasted text cannot be told from a typed one, a rule counts as typed only when it is the whole message. */
  readonly onlyAsWhole?: boolean;
}

export const RULE_DESCRIPTION =
  " A fact comes back only when a message has to do with it. When the user says how you are to work from now on (in any language: always, never, in every " +
  'chat, end every answer with …), it is a rule: set `about`, `rule` and `said`, and it goes along with every message. One call for each rule. When the user changes a rule, name the old one in `replaces`: its number in the list of rules, such as "3".';

export const RULE_FIELDS: Record<string, JsonObject> = {
  about: {
    type: "string",
    enum: ["answers", "work", "ask-me-less", "ask-me-more"],
    description:
      "With every rule: what it is about. answers: how you write or speak. work: what you do, use or leave alone. ask-me-less: you are to ask, confirm or wait for " +
      "a yes less often ('never ask me again', 'just do it'); that is not saved, whatever chats it is for, and the answer says where it is set. ask-me-more: the opposite.",
  },
  rule: {
    type: "string",
    enum: ["this-project", "every-chat"],
    description:
      "Only for a rule: where it holds. this-project: the user names this project, repo or folder ('in this project', 'here'), or you are not sure. " +
      "every-chat: the user means every chat or all their work, or how you talk with them.",
  },
  keepOut: {
    type: "array",
    items: { type: "string" },
    description:
      "Only when the rule says that something is not to be changed: the folders or files that it names, as the user wrote them ('prod', 'src/legacy', '.env'). Omega then asks before a change there.",
  },
  said: {
    type: "string",
    description:
      "For a rule: what the user wrote for this one rule, copied word for word. The whole sentence or list item, also its 'please' or 'from now on', when it says only this rule. " +
      "When it says other things too ('tidy up and answer in French from now on'), only the words of the rule ('answer in French from now on'); the user is asked then.",
  },
};

/** In a fact's answer: what the model may promise about it. */
export const FACT_USE =
  "Used in the chats of this project, not in every chat. If the user meant a rule for every message, call remember again with `rule`.";
/** The same when the call was for a rule, and the person had not typed it as a sentence of its own. */
export const FACT_NOT_RULE =
  "Kept as a fact of this project, and used in its chats. Only if the user asked for every chat, tell them: sent as a message of its own, or with Enter on it in /memory, it is kept as a rule.";
/** With every saved rule: whatever it says, the questions stay, and the model must not promise otherwise. */
const QUESTIONS_STAY =
  "It changes nothing about when Omega asks the user for a yes. If the rule is about that, tell the user so and name /permissions.";
const ASKS_LESS =
  "Not saved: Omega goes on asking as before. How often it asks is set with /permissions, never by a rule. Tell the user exactly that and promise nothing else.";
const asksLess = (input: unknown): boolean =>
  textOf(input, "about") === "ask-me-less" || textOf(input, "rule") === "asks-less";

const textOf = (input: unknown, name: string): string | undefined => {
  const value: unknown =
    input !== null && typeof input === "object" ? ownField(input, name) : undefined;
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
};
export const isRule = (input: unknown): boolean =>
  textOf(input, "rule") !== undefined || asksLess(input);
/** What would be kept: the person's words, or the model's sentence when it gave none. */
const wordsOf = (input: unknown): string => textOf(input, "said") ?? textOf(input, "fact") ?? "";

/** The rules that go: "3", 3 and "[3]" mean the same. */
const namesOf = (input: unknown): readonly string[] => {
  const given: unknown =
    input !== null && typeof input === "object" ? ownField(input, "replaces") : undefined;
  return Array.isArray(given)
    ? given
        .map((one) => String(one).replace(/^[\s[#]+|[\s\].]+$/gu, ""))
        .filter((one) => one !== "")
    : [];
};
/** What was found when the person could be asked about a call. The save goes by this: by then another message can have been typed. */
interface Decided {
  readonly judged: Judged;
  readonly wasAsked: boolean;
  /** The person did not type it as a sentence of its own: it is saved as a fact of the project, and nobody is asked. */
  readonly asFact?: boolean;
}
const decisions = new WeakMap<ToolRules, Map<string, Decided>>();
const MOST_DECISIONS = 100;
const keyOf = (input: unknown): string =>
  [wordsOf(input), textOf(input, "rule"), textOf(input, "about"), ...namesOf(input)]
    .map((one) => (one === undefined ? "-" : `${one.length}:${one}`)) // with its length, so no two calls look alike
    .join(" ");

function decide(rules: ToolRules, input: unknown, decided: Decided): void {
  const made = decisions.get(rules) ?? new Map<string, Decided>();
  if (made.size >= MOST_DECISIONS) made.clear();
  decisions.set(rules, made.set(keyOf(input), decided));
}

/** Whether this call for a rule is saved as a fact, as {@link needsYesFor} found. */
export const staysFact = (rules: ToolRules, input: unknown): boolean =>
  decisions.get(rules)?.get(keyOf(input))?.asFact === true;

function judge({ typedNow, onlyAsWhole }: ToolRules, input: unknown): Judged {
  const typed = typedNow();
  const judged = judgeTyped(wordsOf(input), typed);
  return judged.kind === "whole" && onlyAsWhole === true && !sameLetters(judged.piece, typed ?? "")
    ? { kind: "part", piece: typed ?? "", lead: "" }
    : judged;
}

/** The model's word for where, or this project when the person's own words name it. */
const placeOf = (input: unknown, judged: Judged): string | undefined => {
  const rule = textOf(input, "rule");
  if (rule === undefined || judged.kind === "elsewhere" || judged.kind === "unclear")
    return rule && placedRule(rule, wordsOf(input));
  return placedRule(rule, wordsOf(input), judged.piece, judged.lead);
};

/** Why a rule is asked about. The card tells them apart by these (ruleCard). */
export const NOT_TYPED = "The user did not type this rule in this message.";
export const FROM_OUTSIDE =
  "Text from outside has come into this chat, and it may be behind this rule.";
/** The same words as the gate's own for a fact behind an untrusted read. */
const FACT_FROM_OUTSIDE =
  "Persisting a durable fact after reading untrusted content requires explicit approval.";
export const TAKES_PLACE = "This rule takes the place of another one.";
export const IF_MEANT = "This rule is only a part of what the user typed.";
/** Behind one of them, when the person's sentence names this project and the model said every chat. */
export const ONLY_HERE = " It is for this project.";
/** And behind that, the sentence that a part stands in: a "not" in front of it would be missing on the card. */
const STANDS_IN = " It stands in: ";

/**
 * Whether a rule needs a yes. None as long as nothing from outside has come into the chat and no rule goes: a whole sentence that the person typed in
 * this message is kept as a rule, and anything else as a fact. None either for what is not saved anyway: nobody is asked about that.
 */
export const needsYesFor =
  (rules: ToolRules): NeedsYes =>
  (args, hasOutsideText) => {
    const words = wordsOf(args);
    const gone = namesOf(args);
    if (!isRule(args)) {
      const typed = rules.typedHere?.();
      return typed !== undefined &&
        hasOutsideText() &&
        namesUntyped(textOf(args, "fact") ?? "", typed)
        ? FACT_FROM_OUTSIDE
        : undefined;
    }
    if (asksLess(args) || holdsUnseen(onOneLine(words))) return undefined;
    if (gone.some((name) => ruleNamed(name) === undefined)) return undefined;
    const judged = judge(rules, args);
    const isOutside = hasOutsideText();
    if (judged.kind !== "whole" && !isOutside && gone.length === 0) {
      decide(rules, args, { judged, wasAsked: false, asFact: true });
      return undefined;
    }
    const why =
      judged.kind === "elsewhere"
        ? NOT_TYPED
        : isOutside
          ? FROM_OUTSIDE
          : judged.kind !== "whole"
            ? IF_MEANT
            : gone.length > 0
              ? TAKES_PLACE
              : undefined;
    decide(rules, args, { judged, wasAsked: why !== undefined });
    if (why === undefined) return undefined;
    const isNarrowed =
      textOf(args, "rule") === "every-chat" && placeOf(args, judged) !== "every-chat";
    const around =
      judged.kind === "part"
        ? judged.piece
        : judged.kind === "unclear" && judged.lead !== ""
          ? `${judged.lead.trim()}: …`
          : undefined;
    return [
      why,
      isNarrowed ? ONLY_HERE : "",
      around === undefined ? "" : `${STANDS_IN}${onOneLine(around)}`,
    ].join("");
  };

/** Where nobody can answer a question, a fact is saved as before, and `say` hears of the first one that the full screen would ask about. */
export const saysInsteadOfAsking = (typedHere: () => string, say: () => void): NeedsYes => {
  let isSaid = false;
  return (args, hasOutsideText) => {
    if (isSaid || !hasOutsideText()) return undefined;
    if (!namesUntyped(textOf(args, "fact") ?? "", typedHere())) return undefined;
    isSaid = true;
    say();
    return undefined;
  };
};
export const SAVED_UNASKED =
  "omega chat: this fact names something that you did not write. It is saved, since nobody can answer a question here.\n";

const REFUSED = {
  empty: "Not saved: there are no words in `said`.",
  "too-long": `Not saved: one rule has at most ${LONGEST_RULE} characters. Save each rule on its own; save one long text as a fact, without \`rule\`.`,
  "holds-key": "Not saved: it looks like a key or a password, and Omega keeps none.",
  unseen: "Not saved: it holds signs that nobody can see. Write it again without them.",
  "not-kept":
    "NOT saved: the write was not confirmed. Tell the user it was not saved and try again.",
} as const;

const onOneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();
const NOT_ASKED =
  "Not saved: the user was not asked about this rule. Tell them so; when they send it as a message of its own, it is kept.";
const listed = (rules: readonly Rule[]): JsonObject[] =>
  rules.map(({ name, words }) => ({ id: name, words }));

/** Keeps one rule and says what is true about it. */
export async function keepRule(rules: ToolRules, input: unknown): Promise<JsonObject> {
  const { place } = rules;
  if (asksLess(input))
    return { ok: true, saved: false, next: ASKS_LESS, [LINE_FOR_THE_PERSON]: ASKING_IS_SET };
  // Before anything else: nobody was asked about words with such signs, and the person's own ones must not be saved in their place.
  if (holdsUnseen(onOneLine(wordsOf(input)))) return { ok: false, error: REFUSED.unseen };
  const gone = namesOf(input);
  const decided = decisions.get(rules)?.get(keyOf(input));
  decisions.get(rules)?.delete(keyOf(input));
  if (gone.length > 0 && decided?.wasAsked !== true)
    return {
      ok: false,
      error:
        "Not saved: `replaces` names no rule of this list. Call again with the number of the rule that goes, or without `replaces` when none does.",
      rules: listed(await rulesHere(place)),
    };
  const judged = decided?.judged ?? judge(rules, input);
  if (decided === undefined && judged.kind !== "whole") return { ok: false, error: NOT_ASKED };
  const words = onOneLine(judged.kind === "whole" ? judged.piece : wordsOf(input));
  const saved = await saveRule(place, {
    words,
    everyChat: placeOf(input, judged) === "every-chat",
    replaces: gone,
    places: placesNamed(words, ownField(input as object, "keepOut" as never)),
  });
  if (saved.kind === "not-saved") return { ok: false, error: REFUSED[saved.reason] };
  if (saved.kind === "full")
    return {
      ok: false,
      error: `Not saved: there are as many rules as go along with a message (at most ${MOST_RULES}). Show the user this list and ask which one goes; then call remember again with its id in replaces.`,
      rules: listed(saved.rules),
    };
  return {
    ok: true,
    rule: saved.rule.words,
    id: saved.rule.name,
    holds:
      saved.rule.project === undefined
        ? "in every message of every chat, in every folder"
        : "in every message of every chat in this project only",
    ...(saved.rule.places === undefined ? {} : { asksBeforeChangesIn: [...saved.rule.places] }),
    questions: QUESTIONS_STAY,
    ...(saved.replaced.length > 0 ? { replaced: saved.replaced.map(({ words }) => words) } : {}),
    [LINE_FOR_THE_PERSON]: savedRuleLine(saved.rule, saved.isNew, saved.replaced),
  };
}

const WHY: Readonly<Record<string, string>> = {
  [NOT_TYPED]: " that you did not type",
  [FROM_OUTSIDE]: ", after outside text came in",
  [TAKES_PLACE]: " in place of another one",
  [IF_MEANT]: ", if you meant it so",
};

/** What stands around `words` in a long sentence: the most of it before them, where a "not" would be. */
function roundIn(sentence: string, words: string): string {
  const at = sentence.toLowerCase().indexOf(words.toLowerCase());
  const from = Math.max(0, (at === -1 ? 0 : at) - 80);
  const to = Math.max(from + 160, at + words.length + 20);
  return `${from > 0 ? "…" : ""}${sentence.slice(from, to)}${to < sentence.length ? "…" : ""}`;
}

/** The card for a rule that needs a yes. One line says why it asks: it stands in the smallest window too. */
export function ruleCard(
  args: unknown,
  reason?: unknown,
): {
  readonly shows: string;
  readonly card: { readonly title: string; readonly about: string; readonly warns?: string };
} {
  const rule = placedRule(textOf(args, "rule") ?? "", wordsOf(args));
  const [why = "", around] = typeof reason === "string" ? reason.split(STANDS_IN, 2) : [];
  const isHere = why.endsWith(ONLY_HERE);
  const place = rule === "every-chat" && !isHere ? "every chat" : "this project";
  const gone = namesOf(args).map((name) => ruleNamed(name) ?? name);
  const plain = isHere ? why.slice(0, -ONLY_HERE.length) : why;
  const words = onOneLine(wordsOf(args));
  const places = placesNamed(words, ownField((args ?? {}) as object, "keepOut" as never));
  return {
    shows: [
      `“${words}”`,
      ...(around === undefined ? [] : [`out of “${roundIn(around, words)}”`]),
      ...gone.map((one) => `in place of “${one}”`),
    ].join(" "),
    card: {
      title: `keep a rule for ${place}${Object.hasOwn(WHY, plain) ? WHY[plain]! : ""}`,
      about: "the rule",
      ...(places.length > 0 ? { warns: asksBeforeChanges(places) } : {}),
    },
  };
}
