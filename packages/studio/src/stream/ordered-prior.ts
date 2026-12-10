// A run's frames in `values` mode carry the conversation before the run (chat-messages-state.ts). That conversation is read when the
// run's first event arrives: a run queued behind another starts after it ended, so the earlier run's turns are in the read. Events,
// the end of the stored part and the end of the run are handled in the order they arrived, each after the read.
import type { ChatPrior } from "../threads/thread-messages.js";

export interface OrderedPrior {
  /** Handles an event with the conversation before its run (undefined when no read is needed). */
  event(step: (prior: ChatPrior | undefined) => void): void;
  /** Handles a notice that is not an event, after every event that arrived before it. */
  notice(step: () => void): void;
}

/**
 * `load` reads the conversation; without it nothing is read and every step runs at once, as it arrives. A step that throws goes to
 * `fail`, and the steps after it do not run.
 */
export function orderedPrior(load: (() => Promise<ChatPrior>) | undefined, fail: (error: unknown) => void): OrderedPrior {
  let failed = false;
  const stop = (error: unknown): void => {
    failed = true;
    try { fail(error); } catch { /* The queue is stopped even if reporting the failure fails. */ }
  };
  if (load === undefined) {
    const run = (step: () => void): void => {
      if (failed) return;
      try { step(); } catch (error) { stop(error); }
    };
    return { event: (step) => run(() => step(undefined)), notice: run };
  }
  let prior: ChatPrior | undefined;
  let tail: Promise<void> = Promise.resolve();
  const queue = (step: () => Promise<void> | void): void => {
    tail = tail.then(() => failed ? undefined : step()).catch(stop);
  };
  return {
    event: (step) => queue(async () => step(prior ??= await load())),
    notice: (step) => queue(step)
  };
}
