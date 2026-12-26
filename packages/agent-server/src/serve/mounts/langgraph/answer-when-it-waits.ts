// An answer that comes a moment too early: one concern. A question reaches the client as the run reaches it, before Studio has recorded that
// the run waits. An answer sent at once (LangGraph's SDK does) is refused then, though nothing is wrong with it: it is tried again until
// the run waits, for as long as a run of the thread still runs.

/** The first wait between two tries; it doubles up to `MAX_DELAY_MS`, so one answer costs a few reads, not a poll storm. */
const FIRST_DELAY_MS = 100;
const MAX_DELAY_MS = 1_000;

export interface AnswerWait {
  /** Whether this refusal can be one of an answer that came too early; any other error ends it. */
  readonly tooEarly: (error: unknown) => boolean;
  /** Whether a run of the thread runs or is queued now. */
  readonly runs: () => Promise<boolean>;
  /** The client has left: nobody waits for the answer. */
  readonly gone: () => boolean;
  /** How long the run may take to record that it waits. */
  readonly settleMs: number;
}

/**
 * Sends the answer, and again while the run is still on its way to its question. When nothing runs any more it is sent once more before
 * the refusal counts: the run can have begun to wait after the refused try, and then the question is open now.
 */
export async function answerWhenItWaits<T>(answer: () => Promise<T>, wait: AnswerWait): Promise<T> {
  const deadline = Date.now() + wait.settleMs;
  let nothingRan = false;
  for (let delay = FIRST_DELAY_MS; ; ) {
    try {
      return await answer();
    } catch (error) {
      if (!wait.tooEarly(error) || Date.now() + delay > deadline || wait.gone()) throw error;
      if (await wait.runs()) {
        nothingRan = false;
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, MAX_DELAY_MS);
      } else if (nothingRan) throw error;
      else nothingRan = true;
      if (wait.gone()) throw error;
    }
  }
}
