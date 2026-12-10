/**
 * slash-question-channel — one line of typed input, asked by a command, answered by the surface.
 *
 * THE DEFECT THIS OWNS (OMEGA-QA-011 / QA-0054, P0). `/setup wizard` is a 20-question interactive
 * flow. In the TUI it showed `running /setup Ns · esc to interrupt` and nothing else — still spinning
 * at 60 s with no prompt ever rendered, Esc doing nothing, and Ctrl-C dumping every stage, every
 * prompt and every default on screen at once. Two causes, both structural:
 *
 *   1. NO ANSWER CHANNEL. `setupAnswerSource` falls back to reading stdin when the surface supplies
 *      no `readControlLine`. Ink holds stdin in raw mode, so that read never resolves and the await
 *      never returns — an unbounded wait, not a slow one.
 *   2. NO OUTPUT UNTIL THE END. The TUI's capturing io buffers a command's writes and renders them
 *      when its promise settles, so even a working wizard would paint all 20 prompts at once.
 *
 * THE SEAM. A command that needs a line of input asks THIS channel. `ask()` publishes everything the
 * command has written since the previous question — which is exactly its next prompt — and returns a
 * promise the surface resolves when the user answers. One question on screen at a time, because a
 * question cannot open until the previous one closed.
 *
 * CANCELLATION IS AN ANSWER TOO. `cancel()` makes this and every later `ask()` reject with
 * {@link SlashQuestionCancelled}. The generator that feeds the wizard turns that into ordinary
 * iterator exhaustion, and the wizard's own `!next.done` guards then take their default path — which
 * ends at `Write this config [no]` and returns its normal "not written (declined)" receipt. So Esc
 * cancels through the command's existing, tested decline path instead of throwing an error card.
 *
 * Pure state + promises. No React, no I/O, no ambient clock: the controller supplies `readPrompt`,
 * the surface drives `answer`/`cancel`, and this module owns only the handshake.
 */

/** The sentinel a pending `ask()` rejects with when the surface cancels. */
export class SlashQuestionCancelled extends Error {
  constructor() {
    super("the question was cancelled");
    this.name = "SlashQuestionCancelled";
  }
}

/** True for the cancellation sentinel, however it crossed a module boundary. */
export function isSlashQuestionCancelled(error: unknown): boolean {
  return error instanceof SlashQuestionCancelled
    || (typeof error === "object" && error !== null && (error as { name?: unknown }).name === "SlashQuestionCancelled");
}

/** A question waiting for an answer. */
export interface SlashQuestion {
  /** Monotonic id, so a stale answer from a superseded question cannot resolve the current one. */
  readonly id: number;
  /** Everything the command wrote since the previous question: its prompt, verbatim. */
  readonly prompt: string;
}

export interface SlashQuestionChannel {
  /**
   * Ask for one line. Publishes the pending prompt to the subscriber and resolves with the answer.
   * Rejects with {@link SlashQuestionCancelled} if the surface cancels — before or during the wait.
   */
  readonly ask: () => Promise<string>;
  /** The open question, if any. */
  readonly pending: () => SlashQuestion | undefined;
  /** Answer the open question if it matches the supplied id. */
  readonly answer: (text: string, id?: number) => boolean;
  /** Cancel the matching question; without an id, cancel the session even when idle. */
  readonly cancel: (id?: number) => boolean;
  /** Subscribe to open/close transitions (`undefined` ⇒ no question is open). */
  readonly onChange: (listener: ((question: SlashQuestion | undefined) => void) | undefined) => void;
  /** Re-arm when a session is admitted; settle any open question and clear cancellation. */
  readonly reset: () => void;
}

export interface SlashQuestionChannelOptions {
  /**
   * Return (and consume) everything the running command has written since the last call. The channel
   * never formats it: what the command wrote IS the prompt, so a reword needs no change here.
   */
  readonly readPrompt: () => string;
}

/** A fresh channel. One question at a time; a second `ask()` while one is open is a programming error. */
export function createSlashQuestionChannel(options: SlashQuestionChannelOptions): SlashQuestionChannel {
  let nextId = 1;
  let open: { readonly question: SlashQuestion; readonly resolve: (value: string) => void; readonly reject: (error: unknown) => void } | undefined;
  let cancelled = false;
  let listener: ((question: SlashQuestion | undefined) => void) | undefined;

  const publish = (question: SlashQuestion | undefined): void => {
    listener?.(question);
  };

  return {
    ask() {
      if (cancelled) {
        // Already cancelled: refuse without opening anything, so a wizard mid-flight unwinds through
        // its own default path on the very next question rather than one per remaining stage.
        return Promise.reject(new SlashQuestionCancelled());
      }
      if (open !== undefined) {
        return Promise.reject(new Error("a question is already open on this channel"));
      }
      const question: SlashQuestion = { id: nextId, prompt: options.readPrompt() };
      nextId += 1;
      return new Promise<string>((resolve, reject) => {
        open = { question, resolve, reject };
        publish(question);
      });
    },
    pending() {
      return open?.question;
    },
    answer(text, id) {
      const current = open;
      if (current === undefined || (id !== undefined && current.question.id !== id)) {
        return false;
      }
      open = undefined;
      publish(undefined);
      current.resolve(text);
      return true;
    },
    cancel(id) {
      if (id !== undefined && open?.question.id !== id) return false;
      // Latch BEFORE resolving, so the command's next `ask()` (scheduled synchronously off this
      // rejection) also refuses instead of opening a question nobody is watching.
      const wasOpen = open;
      cancelled = true;
      open = undefined;
      if (wasOpen === undefined) {
        return false;
      }
      publish(undefined);
      wasOpen.reject(new SlashQuestionCancelled());
      return true;
    },
    onChange(next) {
      listener = next;
    },
    reset() {
      // Re-arming must not ORPHAN a promise. Clearing `open` without settling it left whatever was
      // awaiting `ask()` hanging forever — the same unbounded wait this module exists to remove.
      const orphan = open;
      cancelled = false;
      open = undefined;
      if (orphan !== undefined) {
        publish(undefined);
        orphan.reject(new SlashQuestionCancelled());
      } else {
        publish(undefined);
      }
    },
  };
}

/**
 * Narrow a controller's attached question channel back out — the same `Object.assign` + narrowing
 * pattern `tuiSteerOf` / `tuiTurnQueueOf` use, so `ChatTuiController` never has to change and a
 * controller without one (mock/demo) simply reports `undefined`.
 */
type TuiSlashQuestionChannel = Pick<SlashQuestionChannel, "pending" | "onChange"> & {
  readonly answer: (text: string, id: number) => boolean;
  readonly cancel: (id: number) => boolean;
};

export function tuiSlashQuestionOf(controller: unknown): TuiSlashQuestionChannel | undefined {
  const candidate = typeof controller === "object" && controller !== null
    ? (controller as { slashQuestions?: unknown }).slashQuestions
    : undefined;
  if (typeof candidate !== "object" || candidate === null) return undefined;
  const shape = candidate as Partial<TuiSlashQuestionChannel>;
  return typeof shape.pending === "function"
    && typeof shape.answer === "function"
    && typeof shape.cancel === "function"
    && typeof shape.onChange === "function"
    ? (candidate as TuiSlashQuestionChannel)
    : undefined;
}

/** The hint shown under an open question, so the two keys that resolve it are never in doubt. */
export function slashQuestionHint(): string {
  return "⏎ submit your answer · esc cancel (nothing is written unless you confirm)";
}
