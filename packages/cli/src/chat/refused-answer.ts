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
import { ownField } from "../own-fields.js";
import { isTaskTreeReminder } from "./task-tree-reminder.js";
import { safeTuiDetailText } from "./tui/error-safety.js";
import { contentToText } from "./utils.js";

export interface RefusedAnswer {
  readonly answer: string;
  /** What the second model found, in its own words. */
  readonly flaw: string;
}

/** Core reads it on a verdict: the whole message that sends the agent back, in place of the runtime's own sentence (runtime.ts). */
export const SEND_BACK: unique symbol = Symbol.for("omega.adversarial-verify.send-back");

/**
 * What the agent reads when the check sends it back, in place of the runtime's own sentence. It arrives as a message of the
 * user, so it says who speaks and whose rule it holds: else the last answer tells the person that they forbade something.
 */
export function sendBackWords(flaw: string): string {
  return (
    "[ADVERSARIAL-VERIFY] Do not finish yet. This note comes from Omega, not from the person: they have asked for nothing new and have forbidden nothing new. What they asked for and what they forbade before still holds. " +
    `They have your answer on the screen. A second look at the work found: ${withStop(flaw)} ` +
    "Repair the work itself and run a check that proves it. Keep what you made: do not begin again, and do not start another team or plan for this point alone (a rule of Omega for this step, not of the person). " +
    "If this point cannot be done here at all, leave the work as it is. " +
    "Then write a last answer that stands alone: what you made, where it is, how to open or run it, what you changed now, and openly what is not as they asked. " +
    "Do not speak of this note or its rule in it."
  );
}

/** The line below a refused answer. The words of the second model are masked and bounded like every other model text in a system line. */
export const refusedAnswerLine = (flaw: string): string =>
  `↻ A second look found: ${withStop(safeTuiDetailText(flaw))} Omega works on it.`;

/** Stands in place of a last answer that is word for word the refused one above it. */
export const SAME_ANSWER_LINE = "Omega stays with this answer.";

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
   * row, because a system row is not saved with the chat, and a reopened one would hold a refuted claim as true. The surface
   * writes it before the turn's last answer, however the turn ends: what stands on the screen, the model knows too. Once.
   */
  takeRows(): Message[];
  /** The last refused answer of this turn that was shown whole. */
  onScreen(): string | undefined;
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
  let rows: Message[] = [];
  let onScreen: string | undefined;
  const observe = (event: TraceEvent): boolean => {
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
    if (!shown.has(refused.answer)) {
      shown.add(refused.answer);
      try {
        show(refused);
        onScreen = refused.answer;
        rows.push({
          role: "assistant",
          content: `${refused.answer.trimEnd()}\n\n[a check found something in this answer: ${withStop(safeTuiDetailText(refused.flaw))} Omega went on working after it]`,
        });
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
      const taken = rows;
      rows = [];
      return taken;
    },
    onScreen: () => onScreen,
    newTurn() {
      waiting = onScreen = undefined;
      rows = [];
      shown.clear();
    },
  };
}
