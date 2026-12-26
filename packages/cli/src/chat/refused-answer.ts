/**
 * A finished answer is never taken away.
 *
 * When the second model refuses an answer, the agent goes back to work and writes another one. The refused answer used
 * to vanish without a word, and with it what was made, where it is and how to open it. A surface with a person at it
 * shows the answer at that moment, with what the check found below it, and the agent is told that the person has it.
 *
 * The check hands the answer over before the runtime decides what happens next; only the runtime's own
 * `model.adversarial_verify.refuted` event says whether the agent goes back (`exhausted: false`) or this very answer is
 * delivered. So the answer waits here for that event and is never shown twice.
 */
import type { Message, ModelStreamEvent, TraceEvent, TraceSink } from "@omega/core";
import { cutForDisplay, maskForDisplay } from "../display-cut.js";
import { ownField } from "../own-fields.js";
import { isTaskTreeReminder } from "./task-tree-reminder.js";
import { safeTuiDetailText } from "./tui/error-safety.js";
import { contentToText } from "./utils.js";

export interface RefusedAnswer {
  readonly answer: string;
  /** What the second model found, in its own words. */
  readonly flaw: string;
}

/** Core sets it beside the claimed solution of a check when that is made of parts which the output limit cut: the last one alone (runtime.ts). */
const LAST_PART: unique symbol = Symbol.for("omega.adversarial-verify.last-part");

/** What a surface shows of an answer that a check refused: the cut parts stand on the screen already, each for itself. */
export function lastPartOf(input: {
  readonly claimedSolution: string;
  readonly [LAST_PART]?: unknown;
}): string {
  const last = Object.hasOwn(input, LAST_PART) ? input[LAST_PART] : undefined;
  return typeof last === "string" ? last : input.claimedSolution;
}

/** Core reads it on a verdict: the whole message that sends the agent back, in place of the runtime's own sentence (runtime.ts). */
export const SEND_BACK: unique symbol = Symbol.for("omega.adversarial-verify.send-back");

/**
 * What the agent reads when the check sends it back, in place of the runtime's own sentence. It arrives as a message of the
 * user, so it says who speaks and whose rule it holds: else the last answer tells the person that they forbade something.
 */
export function sendBackWords(flaw: string, isWork = true): string {
  if (!isWork) return sendBackToAnswer(flaw);
  return (
    "[ADVERSARIAL-VERIFY] Do not finish yet. This note comes from Omega, not from the person: they have asked for nothing new and have forbidden nothing new. What they asked for and what they forbade before still holds. " +
    `They have your answer on the screen. A second look at the work found: ${withStop(flaw)} ` +
    "Repair the work itself and run a check that proves it. Keep what you made: do not begin again, and do not start another team or plan for this point alone (a rule of Omega for this step, not of the person). " +
    "If this point cannot be done here at all, leave the work as it is. " +
    "Then write a last answer that stands alone: what you made, where it is, how to open or run it, what you changed now, and openly what is not as they asked. " +
    "Do not speak of this note or its rule in it."
  );
}

/**
 * The same for somebody who only wants to be told something: a comparison, an explanation. Asked "what you made, where it is", the
 * agent wrote a file that nobody wanted and a last answer about that file alone, and the comparison was gone.
 */
function sendBackToAnswer(flaw: string): string {
  return (
    "[ADVERSARIAL-VERIFY] Do not finish yet. This note comes from Omega, not from the person: they have asked for nothing new and have forbidden nothing new. What they asked for and what they forbade before still holds. " +
    `They have your answer on the screen. A second look at it found: ${withStop(flaw)} ` +
    "Put that right. Look up what you need for it in three steps at most; what you do not find there, say openly instead of searching on. Do not start another team or plan for this point alone (a rule of Omega for this step, not of the person). " +
    "Because of this note alone, write no file and run no command that changes something. Only when they asked for a file, a change or a command and just that is missing or wrong, do it now and check it. " +
    "Then write the whole answer once more: everything they asked for, as full as before, with this point put right in it. It takes the place of the one on the screen. " +
    "If this point cannot be put right here, say so in one sentence of it. " +
    "Do not speak of this note or its rule in it."
  );
}

/** The line below a refused answer, true also when Omega keeps it or is stopped before it is done. The words of the second model are masked and bounded like every other model text in a system line. */
export const refusedAnswerLine = (flaw: string): string =>
  `A second look sees this differently: ${withStop(safeTuiDetailText(flaw))}`;

/** The runtime takes an answer back for one of these reasons, before a second look at it, and lets the agent go on (runtime.ts). */
const GOES_ON: ReadonlySet<string> = new Set([
  "output_truncation",
  "completion_contract_unmet",
  "completion_audit",
  "verify_before_finish",
  "contract_verify",
  "pid_final_verify",
  "pre_finish_verify",
  "action_follow_through",
]);

/** What the list of steps says of such an answer; undefined when the agent does not go on after it. */
export const goesOnLine = (reason: string | undefined): string | undefined => {
  if (reason === undefined || !GOES_ON.has(reason)) return undefined;
  return reason === "output_truncation"
    ? "Omega went on: the answer had reached the length limit of the model."
    : "Omega went on: it was not done yet.";
};

/** Core's reasons for taking back an answer that it then hands over whole (runtime.ts): nothing is lost, so nothing is said. */
const COMES_BACK: ReadonlySet<string> = new Set([
  "adversarial_verify_refuted",
  "verification_not_passed",
  "canonical_response_changed",
]);

/** What the full screen does with a text that the runtime took back. */
export interface TakenBack {
  /** The person has read it and it does not come again: it stays in the chat, with the line below it. */
  readonly kept?: string;
  /** "" when it goes without a word. */
  readonly line: string;
}

/** For one chat. A try that is word for word the one before it in the turn says nothing new: the first one stands there. */
export function createTakenBack(): (
  turn: number,
  reason: string | undefined,
  text: string,
) => TakenBack {
  let last = "";
  return (turn, reason, text) => {
    if (reason !== undefined && COMES_BACK.has(reason)) return { line: "" };
    const line = goesOnLine(reason);
    if (line === undefined)
      return { line: `The unfinished reply was taken back (${reason ?? "unspecified"}).` };
    const now = `${String(turn)} ${line} ${text.trim()}`;
    if (now === last) return { line: "" };
    last = now;
    return text.trim() === "" ? { line: "" } : { kept: text, line };
  };
}

/**
 * What the model is told after a reply that was cut at the output limit and stays on the screen, in place of the runtime's own
 * sentence, which asks for the next step or a short summary: with it the model often began its text again.
 */
const GO_ON_WORDS =
  "Your previous reply was cut off at the output token limit. The person has it on the screen up to there. Go on exactly where it stopped, even in the middle of a line, and repeat nothing of it: no introduction, no summary. " +
  "If the next step is a tool call and not more text, make that call now. Keep reasoning concise.";

/** A cut answer is as long as the model can write, and its row goes along with every later message: a long one is shortened. */
const TOLD_WHOLE = 12_000;
const TOLD_START = 8_000;
const TOLD_END = 3_000;

/** The first and the last part, each between two words: half a key is not known as one any more. */
function startAndEnd(text: string): string {
  if (text.length <= TOLD_WHOLE) return text;
  const start = cutForDisplay(text, TOLD_START);
  const words = start.replace(/\S*$/u, "").trimEnd();
  const end = maskForDisplay(text).slice(-TOLD_END).replace(/^\S*/u, "").trim();
  return `${words === "" ? start : words}\n\n[the middle of this answer is left out here; the person has read all of it]\n\n${end}`.trimEnd();
}

/** What the conversation keeps of such an answer. */
const wentOnRow = (answer: string, reason: string | undefined): Message => ({
  role: "assistant",
  content: `${startAndEnd(answer.trim())}\n\n${
    reason === "output_truncation"
      ? "[this answer was cut off at the length limit of the model. Omega went on after it]"
      : "[Omega was not done yet with this answer and went on working after it]"
  }`,
});

/** Whether the last answer only says what changed, instead of taking the place of the one that the person has just read. */
export const onlySaysWhatChanged = (last: string, shown: string | undefined): boolean =>
  shown !== undefined && last.trim() !== "" && last.trim().length * 2 < shown.trim().length;

/** The two together, for the second model: alone, the short one looks as if the rest had been left out. */
export const withWhatChanged = (shown: string, last: string): string =>
  `${shown.trimEnd()}\n\n[The person has the answer above on the screen. After it the agent said what it changed:]\n${last.trim()}`;

/** Whether the last answer is the one that the person has just read. A changed number or line makes it another one. */
export const isSameAnswer = (last: string, shown: string | undefined): boolean =>
  shown !== undefined && last.trim() !== "" && last.trim() === shown.trim();

const withStop = (text: string): string =>
  /[.!?…]$/u.test(text.trim()) ? text.trim() : `${text.trim()}.`;

export interface RefusedAnswers {
  /** The check refused this answer. `true`: it is shown when the agent goes back to work. */
  refused(refused: RefusedAnswer): boolean;
  /** One event of the run. `true`: the agent goes back to work, and the person has the refused answer in front of them. */
  observe(event: TraceEvent): boolean;
  /** Listens to every event that this sink records. */
  listen(sink: Pick<TraceSink, "record">): void;
  /**
   * What the person has read in this turn, for the conversation: each shown answer, with what the check found at its end. In one
   * row, because a system row is not saved with the chat, and a reopened one would hold a refuted claim as true. When a later answer
   * passed its check, the row says that and leaves out what was found: the model took it for a fact ("No, one mail is missing"), also
   * beside the word that the later answer is right. The surface writes the row before the turn's last answer, however the turn ends:
   * what stands on the screen, the model knows too. Once.
   */
  takeRows(): Message[];
  /** The agent went on by itself after this answer, which the person has read: it goes into the same rows. */
  wentOn(answer: string, reason: string | undefined): void;
  /**
   * For the options of the run: core asks under this symbol what the model is told after a cut (runtime.ts). It has the words of
   * {@link GO_ON_WORDS} once for each cut text that stayed on the screen, and else none.
   */
  readonly goOnAfterCut: object;
  /** The last refused answer of this turn that was shown whole. */
  onScreen(): string | undefined;
  /** A chat that cannot take text back printed this whole answer while it was written, and ended its line. */
  printed(answer: string): void;
  /** Whether this answer stands there already, as the last thing that the model wrote. */
  isPrinted(answer: string): boolean;
  /** A new turn: nothing waits, and the same answer may be shown again. */
  newTurn(): void;
}

/**
 * For a chat that prints an answer as it comes, and cannot take back what it printed. The words of a last answer are kept
 * back for as long as they could be the refused one again. The first other word brings them all. An answer that is the same
 * to its end never reaches `handle`: the end of the turn says that Omega stays with it.
 */
export function withoutSameAnswer<Context>(
  shown: () => string | undefined,
  handle: (event: ModelStreamEvent, context?: Context) => void,
): (event: ModelStreamEvent, context?: Context) => void {
  let kept = "";
  let isOther = false;
  const bring = (context: Context | undefined): void => {
    const words = kept;
    kept = "";
    if (words !== "") handle({ kind: "model.stream.delta", content: words }, context);
  };
  return (event, context) => {
    const before = shown()?.trim();
    if (event.kind === "model.stream.started" || event.kind === "model.stream.retracted") {
      kept = "";
      isOther = false;
    } else if (event.kind === "model.stream.delta" && before !== undefined && !isOther) {
      kept += contentToText(event.content);
      if (before.startsWith(kept.trim())) return;
      isOther = true;
      return bring(context);
    } else if (event.kind === "model.stream.completed" || event.kind === "model.stream.tool_call") {
      if (isSameAnswer(kept, before)) kept = "";
      bring(context);
      isOther = false;
    }
    handle(event, context);
  };
}

export function createRefusedAnswers(show: (refused: RefusedAnswer) => void): RefusedAnswers {
  let waiting: RefusedAnswer | undefined;
  const shown = new Set<string>();
  let rows: ((isRightNow: boolean) => Message)[] = [];
  /** The run of the refused answer, and whether its check has passed a later one. */
  let run: string | undefined;
  let isRightNow = false;
  let onScreen: string | undefined;
  let printed: string | undefined;
  /** The text on the screen was cut, and the model has not been told yet. */
  let isCut = false;
  const observe = (event: TraceEvent): boolean => {
    if (event.kind === "model.adversarial_verify.accepted" && event.runId === run)
      isRightNow = ownField(event.data, "verificationStatus") === "verified";
    // The flaw names the check: a member's own check in between has another one.
    if (
      event.kind !== "model.adversarial_verify.refuted" ||
      waiting === undefined ||
      ownField(event.data, "refutation") !== waiting.flaw
    )
      return false;
    const refused = waiting;
    waiting = undefined;
    if (ownField(event.data, "exhausted") !== false) return false;
    // An answer that was shown before and comes back after another one is printed again as it is written, so it gets its line again.
    if (!shown.has(refused.answer) || isSameAnswer(refused.answer, printed)) {
      shown.add(refused.answer);
      try {
        show(refused);
        onScreen = refused.answer;
        printed = undefined; // what comes now is another answer
        run = event.runId;
        isRightNow = false;
        rows.push((isRight) => ({
          role: "assistant",
          content: `${refused.answer.trimEnd()}\n\n${
            isRight
              ? "[Omega went on working after this answer; the later answer was checked and is right]"
              : `[a check found something in this answer: ${withStop(safeTuiDetailText(refused.flaw))} Omega went on working after it]`
          }`,
        }));
      } catch {
        // A screen that cannot draw it never ends the work.
      }
    }
    return true;
  };
  return {
    refused(refused) {
      const isAnAnswer = refused.answer.trim().length > 0 && !isTaskTreeReminder(refused.answer);
      waiting = isAnAnswer ? refused : undefined;
      return waiting !== undefined;
    },
    observe,
    listen(sink) {
      const record = sink.record.bind(sink);
      sink.record = async (event) => {
        await record(event);
        observe(event);
      };
    },
    takeRows() {
      const taken = rows.map((row) => row(isRightNow));
      rows = [];
      return taken;
    },
    wentOn(answer, reason) {
      rows.push(() => wentOnRow(answer, reason));
      isCut = reason === "output_truncation";
    },
    goOnAfterCut: {
      [Symbol.for("omega.runtime.go-on-after-cut")]: (): string | undefined => {
        const words = isCut ? GO_ON_WORDS : undefined;
        isCut = false;
        return words;
      },
    },
    onScreen: () => onScreen,
    printed: (answer) => {
      printed = answer;
    },
    isPrinted: (answer) => isSameAnswer(answer, printed),
    newTurn() {
      waiting = onScreen = printed = run = undefined;
      rows = [];
      isRightNow = false;
      isCut = false;
      shown.clear();
    },
  };
}
