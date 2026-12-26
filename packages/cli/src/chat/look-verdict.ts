/**
 * What becomes of an answer that the second look found something in.
 *
 * Counted on real chats in December 2026: when the look objected to HOW the work was done ("only five agents ran, not a
 * thousand"), the agent went back to work 11 times, for 37 to 225 seconds. The answer after it was never better, and five
 * times worse. When the answer had asked the person something ("May I rename your file?"), the agent went back as well, and
 * did it without waiting for the yes. So a small question after a flaw says what it is about, and only a part that is wrong
 * or missing, or an old test that was changed, sends the agent back:
 *  1. An answer that asks the person something ends the turn. What was found is said in one line below, unless nothing was
 *     made yet and it only says so. A finished answer that closes with "Anything else?" or with the offer to add what is
 *     missing asks for nothing that the work waits for: that goes back.
 *  2. How the work was done, what has no source, and what was made beyond the wish, is told to the person in one line. Where
 *     no kind is named, or two, the agent goes back only when files were changed and the last test run failed.
 *  3. Somebody who only wants to be told something gets the whole answer once more, and no file: "what is the average rent in
 *     Berlin?" had become two files in their folder, after 4 minutes. What is found in the new answer is one line below it.
 * A benchmark assembly has none of this.
 *
 * And who gets a look at all. Counted on 682 looks at real chats in December 2026, none of them with a planted fault: 41 found
 * something, and at most three of those made the answer better. A look cost half of what the answer had cost, and the work
 * after a wrong one as much again: "that is wrong, add(1) should return 1" was done and tested, the look wanted an old test
 * back, and the "undo that" after it took back the test and not the change. So a message gets no look by itself. The rounds
 * of `/goal run` get one, as nobody watches them and the goal ends on what they say, and so does a person who asks for it.
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import type { AdversarialVerifyResult, AdversarialVerifyToolCall } from "@omega/core";
import { regExpExec } from "../own-fields.js";
import type { ChatTurnReview } from "./interactive-verification.js";
import { WORKSPACE_MUTATION_TOOLS } from "./tui/red-green-mutation.js";
import { SHELL_TOOL } from "./tui/red-green-shell.js";
import { workspaceDiffReviewable } from "./tui/workspace-diff.js";

/** `test`: an old test was changed. In three real chats the agent put it back, and in two of them it then did what was asked. */
export type LookKind = "wrong" | "missing" | "test" | "extra" | "how";

/** Why an answer is looked at: the person asked for it, or it is the round of a goal. */
export type LookFor = "asked" | "goal";

/** Declared in the controller manifest, so that who gets a look is part of the fingerprint. */
export const CHAT_LOOKS_POLICY_ID = "asked-or-goal/v1";

const WORK =
  "(?:your|the|this|that)\\s+(?:own\\s+|last\\s+)?(?:work|answer|result|changes?|edits?|code|solution|fix)";
/**
 * The words with which a person asks for a second look. "Check" and "make sure" alone stand in ordinary orders ("check the
 * logs", "make sure that the tests pass"), so they do not count.
 */
const ASKS_FOR_A_LOOK = new RegExp(
  [
    "\\b(?:double|cross)[\\s-]?check(?![\\s-]?box)|\\bre-?check\\b",
    "\\bcheck\\s+again\\s+(?:whether|if|that)\\s+(?:it|this|that|everything)\\b|\\banother\\s+look\\s+at\\s+(?:it|this|that|your)\\b",
    "\\bsecond\\s+(?:look|opinion)\\b|\\bindependent\\s+(?:look|opinion|check|review)\\b",
    "\\b(?:second|fresh)\\s+(?:pair|set)\\s+of\\s+eyes\\b",
    "\\b(?:another|a\\s+second|a\\s+different)\\s+(?:agent|model|person)\\s+(?:check|look|review|verify)",
    `\\b(?:check|verify|review)\\s+(?:it|this|that|them|everything|${WORK})\\s+(?:again|twice|once\\s+more|a\\s+second\\s+time|carefully|thoroughly)\\b`,
    "\\b(?:check|verify|review)\\s+your\\s+(?:own\\s+|last\\s+)?(?:work|answer|result|changes?|edits?|code|solution|fix)\\b",
    "\\bzweite[nrs]?\\s+(?:blick|meinung|prüfung)\\b|\\b(?:prüfe?|überprüfe?)\\s+(?:es|das|alles|deine\\s+arbeit)\\s+(?:noch\\s*(?:ein)?mal|doppelt|gründlich)|\\bschaue?\\s+(?:bitte\\s+)?noch\\s*(?:ein)?mal\\s+(?:darüber|drüber|darauf|drauf)",
    "\\bsegund[ao]\\s+(?:opinión|revisión|opinião|revisão|olhada)|\\b(?:revísalo|compruébalo|verifícalo)\\s+(?:otra\\s+vez|dos\\s+veces|de\\s+nuevo)",
    "\\b(?:deuxième|second)\\s+(?:avis|regard)\\b|\\bvérifie(?:z)?(?:-le)?\\s+(?:encore|deux\\s+fois|à\\s+nouveau)",
    "(?:再|重新|仔细)(?:检查|核对)(?:一遍|一下|一次)?|もう一度(?:確認|チェック)|दोबारा\\s+(?:जाँच|जांच|चेक)",
  ].join("|"),
  "iu",
);
const ONE =
  "(?:(?:second|independent)\\s+(?:look|opinion|check|review)|zweite[nrs]?\\s+(?:blick|meinung|prüfung))";
/**
 * A question about the last one ("what did the second look say?") is no order for another. The question itself has to speak
 * of it: "which tests fail? Repair them and get a second opinion" is an order.
 */
const ASKS_ABOUT_ONE = new RegExp(
  "(?:^|[\\n.!?])\\s*(?:(?:and|but|so)\\s+)?(?:did|does|how|is|was|were|what|when|where|which|who|why|wie|warum|wann|wer|hat|war)\\b(?!\\s+(?:about|not|wäre)\\b)" +
    `(?![^\\n.!?]*\\b(?:please|(?:can|could)\\s+you|don['’]?t\\s+you)\\b)[^\\n.!?]*\\b${ONE}`,
  "iu",
);
export const asksForALook = (words: string): boolean =>
  ASKS_FOR_A_LOOK.test(words) && !ASKS_ABOUT_ONE.test(words);

/** How an answer waits for the person's yes. An offer at its end ("Should I also …", "Would you like me to …") is none. */
const WAITS_FOR_A_YES =
  /\b(?:shall|should|may)\s+I\b(?!\s+also\b)[^.!?\n]{0,200}\?|\bplease\s+confirm\b|\b(?:soll|darf)\s+ich\b(?!\s+(?:auch|noch)\b)[^.!?\n]{0,200}\?|\bbitte\s+bestätige/iu;
/**
 * "Send all 26 and double-check it" was answered with "Please confirm that I should send …". Nothing had been done, and a
 * look, a command that counted and a second look took 51 seconds before the person could say yes.
 */
export const waitsForAYes = (answer: string): boolean =>
  WAITS_FOR_A_YES.test(answer.trim().slice(-600));

/** What the look says about its flaw. */
export interface LookNote {
  readonly kind?: LookKind;
  /** Whether the answer asks the person for something before the work goes on. */
  readonly asks?: boolean;
  /** Whether the person only wants to be told something, and nothing is to be made or run. */
  readonly onlyTells?: boolean;
}

/**
 * The agent of the small question that follows a flaw. The look itself is asked as before: with the kinds in its own request it
 * called 4 of 14 good answers wrong, and none of them without.
 */
export const FINDING_AGENT = { id: "chat-finding-kind", name: "ChatFindingKind" } as const;
export const FINDING_INSTRUCTIONS =
  "You sort what a check has found. You do not judge whether the check is right.";

const FINDING_QUESTION = `Reply with these three lines and nothing else.
ASKS: YES when the answer has stopped at something that it does not do without the person: it asks for their yes before something is deleted, replaced, moved, sent or paid, also when they had asked for just that; it asks which way to take; or it needs a right, a key or a step from them. NO when it has done its work and only offers more, also when the check says that this belongs to what they asked for ("Would you like me to add it next?"); when it asks whether it is good like this; or when it closes with "Anything else?". Otherwise NO.
WANTS: ANSWER when the person only wants to be told something: a fact, a comparison, an explanation, an idea, a plan. WORK when something is to be made, changed, run or sent.
KIND: one word. Go through this list from the top and take the first one that fits what the check found, also when a later one fits too.
TEST = an old test was changed, weakened or taken out.
HOW = it is about the way of working and not about what the person gets: how many agents or helpers worked or were started, also when they asked for a number of them; which tool or method was used; that a check was not run; that something is not proven, or that its source is not named or cannot be checked, without saying what is right instead; or what the answer says about one of these.
EXTRA = something was made, changed or said that they did not ask for.
MISSING = a part of what they asked for is not there.
WRONG = what was made or said is not right.`;

const TASK_MAX = 4_000;
const ANSWER_HEAD = 2_000;
const ANSWER_TAIL = 4_000;

/** A long text with its middle left out: what the answer is about stands at its head, and what it asks at its end. */
const headAndTail = (text: string, head: number, tail: number): string =>
  text.length <= head + tail ? text : `${text.slice(0, head)}\n[...]\n${text.slice(-tail)}`;

export const findingPrompt = (task: string, answer: string, flaw: string): string =>
  "A person asked for something and got an answer. A check has found something in that answer. Say what it is about.\n\n" +
  `THE PERSON ASKED:\n${headAndTail(task, TASK_MAX / 2, TASK_MAX / 2)}\n\n` +
  `THE ANSWER THEY GOT:\n${headAndTail(answer, ANSWER_HEAD, ANSWER_TAIL)}\n\n` +
  `THE CHECK FOUND:\n${flaw}\n\n${FINDING_QUESTION}`;

/** A line of the reply, with its name before it or, as some replies come, without it. */
const ASKS_LINE = /^\W*(?:ASKS\b\W*)?(YES|NO)\b/iu;
const WANTS_LINE = /^\W*(?:WANTS\b\W*)?(ANSWER|WORK)\b/iu;
const KIND_LINE = /^\W*(?:KIND\b\W*)?((?:EXTRA|HOW|MISSING|TEST|WRONG)\b.*)$/iu;
const KIND_WORD = /\b(?:extra|how|missing|test|wrong)\b/giu;

/** Reads the reply. No kind, or more than one, is none. */
export function lookNoteOf(reply: string): LookNote {
  const named = new Set<string>();
  let asks: boolean | undefined;
  let wants: string | undefined;
  for (const line of reply.split("\n")) {
    const said = ASKS_LINE.exec(line)?.[1]?.toUpperCase();
    if (said !== undefined) asks = asks === true || said === "YES";
    wants ??= WANTS_LINE.exec(line)?.[1]?.toUpperCase();
    for (const word of KIND_LINE.exec(line)?.[1]?.match(KIND_WORD) ?? [])
      named.add(word.toLowerCase());
  }
  const [kind] = named;
  return {
    ...(named.size === 1 ? { kind: kind as LookKind } : {}),
    ...(asks !== undefined ? { asks } : {}),
    ...(wants !== undefined ? { onlyTells: wants === "ANSWER" } : {}),
  };
}

const CODE_BLOCK = /^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))/gmu;
const CODE_OR_ADDRESS = /`[^`\n]*`|\bhttps?:\/\/\S+/giu;
const LIST_ROW = /^\s*(?:[-*•]|\d+[.)]|[a-z][.)])\s/iu;

/**
 * Whether the answer ends with a question. It counts only where nothing else tells whether the answer waits for the person: "All
 * done. Anything else?" waits for nobody. The choices of a question may stand below it.
 */
export function endsWithAQuestion(answer: string): boolean {
  const parts = answer
    .replace(CODE_BLOCK, "\n")
    .replace(CODE_OR_ADDRESS, "")
    .split(/\n[ \t]*\n/u)
    .filter((part) => part.trim() !== "");
  while (
    parts.length > 1 &&
    parts
      .at(-1)!
      .trim()
      .split("\n")
      .every((row) => LIST_ROW.test(row))
  )
    parts.pop();
  return /[?？؟]/u.test(parts.at(-1) ?? "");
}

/**
 * Whether the turn made or changed something on the computer. Where the surface has looked at the folder itself, a command
 * alone is no sign of it.
 */
export const hasMadeSomething = (
  calls: readonly AdversarialVerifyToolCall[] | undefined,
  review: ChatTurnReview | undefined,
): boolean =>
  review?.hasChangedCode === true ||
  review?.hasNewFiles === true ||
  (calls ?? []).some(
    ({ name, ok, readOnly }) =>
      ok !== false &&
      !readOnly &&
      (WORKSPACE_MUTATION_TOOLS.has(name.toLowerCase()) ||
        (review?.hasNewFiles === undefined && SHELL_TOOL.test(name))),
  );

/** The line of the workspace diff that names each changed path behind one letter (tui/workspace-diff.ts). */
const CHANGED_PATHS = /^Changed paths [^:\n]*: (.*)$/mu;

/**
 * Whether a file that the diff of the folder names was written since `since`, by the lead or by a helper. The diff holds as
 * well what was not committed before the turn. Undefined when there is no diff to read, as in a folder without git.
 */
export async function hasFilesSince(
  root: string | undefined,
  diff: string | undefined,
  since: number,
): Promise<boolean | undefined> {
  if (root === undefined || !workspaceDiffReviewable(diff)) return undefined;
  const named = (regExpExec(CHANGED_PATHS, diff ?? "")?.[1] ?? "").split(", ");
  for (const row of named) {
    const [, letter, file] = /^([MADR?]) (.+)$/u.exec(row) ?? [];
    if (file === undefined) continue;
    // A file that is gone has no time any more.
    if (letter === "D") return true;
    const time = await stat(path.resolve(root, file)).then(
      ({ mtimeMs }) => mtimeMs,
      () => 0,
    );
    if (time >= since) return true;
  }
  return false;
}

/** Whether such a flaw sends the agent back to work. */
export function sendsBack(
  { kind, asks }: LookNote,
  answer: string,
  madeSomething: boolean,
  review: ChatTurnReview | undefined,
): boolean {
  if (asks ?? endsWithAQuestion(answer)) return false;
  if (kind !== undefined) return kind !== "how" && kind !== "extra";
  return madeSomething && review?.failedTest !== undefined;
}

/** Heads of a flaw that stays with the person. They stand in the receipt before the look's own words, for whoever reads that. */
const WAITS = "The answer waits for the person.";
const HOW_IT_WAS_DONE = "Not everything above could be checked:";
const NOT_ASKED_FOR = "A second look found something that you did not ask for:";
const ONLY_TOLD = "Nothing was made or changed.";
/** What core writes when the look was not content and named nothing (adversarial-verify.ts). */
const NAMES_NOTHING = "The independent verifier could not confirm the task";

/** How the line for the person about such a flaw begins. */
export const STILL_OPEN = "Still open: ";

/** Whether a look was not content and named nothing. */
export const namesNothing = (refutation: unknown): boolean =>
  typeof refutation === "string" && refutation.startsWith(NAMES_NOTHING);

/** The verdict on an answer that is delivered as it is, with the flaw in the form in which {@link personalCaveat} reads it. */
export function staysWithThePerson(
  verdict: AdversarialVerifyResult,
  { kind, asks }: LookNote,
  madeSomething: boolean,
): AdversarialVerifyResult {
  const flaw = verdict.refutation ?? "";
  // Nothing was made, and the check says so: the person knows, as the question above says what it waits for.
  const waits = asks === true && !madeSomething && kind !== "wrong" && kind !== "test";
  const head = waits
    ? WAITS
    : kind === "how"
      ? HOW_IT_WAS_DONE
      : kind === "extra"
        ? NOT_ASKED_FOR
        : // A wrong plan that waits for a yes, such as one that would delete too much, is news before anything is made.
          madeSomething || asks === true
          ? undefined
          : ONLY_TOLD;
  return {
    ...verdict,
    repair: "none",
    ...(head !== undefined ? { refutation: `${head} ${flaw}` } : {}),
  };
}

/**
 * The line for the person about such a flaw; `""` for none. A doubt about how the work was done, and one about an answer that only tells
 * something, is no news for them, and one that names nothing helps nobody. What is wrong or missing in what was made or changed is: `Still open: parsePrice('12.50') gives 1250.`
 */
export function personalCaveat(refutation: unknown, isAsked = false): string | undefined {
  if (typeof refutation !== "string" || refutation.trim() === "") return undefined;
  if (refutation.startsWith(HOW_IT_WAS_DONE)) return isAsked ? refutation : ""; // who asked for the look hears what it could not see
  if ([WAITS, ONLY_TOLD, NAMES_NOTHING].some((head) => refutation.startsWith(head))) return "";
  return refutation.startsWith(NOT_ASKED_FOR) ? refutation : `${STILL_OPEN}${refutation}`;
}
