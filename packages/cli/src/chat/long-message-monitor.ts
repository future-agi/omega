import type { RuntimeContextManager } from "@omega/core";
import { watchOf } from "./no-progress.js";

/** As many fresh starts as the monitor of the chat gives (`HARNESS_MONITOR_THRESHOLDS`). */
const FRESH_STARTS = 3;

/**
 * Keeps core's monitor from ending a message of many steps. It takes the same call four times in a row, or six replies
 * without a new result, for a model that is stuck: it throws the messages away for a brief and starts afresh, and after the
 * third time it ends the run. It does not see that a model which looks at a build every half minute only waits.
 *
 * So it learns nothing of equal calls while the message waits, and nothing at all once its fresh starts are used up. A
 * circle ends in `no-progress.ts` then, with a last answer and the reason.
 *
 * That holds only for a run that has such a watch (`watchOf`). The same monitor reviews every other run of this chat, of
 * `/delegate`, `/btw` and `/plan` for one, and is the only one that ends it when it goes round in a circle.
 */
export function keepLongMessagesGoing(manager: Pick<RuntimeContextManager, "reviewTurn">): void {
  const review = manager.reviewTurn.bind(manager);
  const usedBy = new Map<string, number>();
  manager.reviewTurn = async (input) => {
    const watch = watchOf(input.sandboxId);
    if (watch === undefined) return review(input);
    const isUsedUp = (usedBy.get(input.sandboxId) ?? 0) >= FRESH_STARTS;
    const { repeatedToolKey: _key, ...rest } = input;
    const calm = { ...rest, repeatCount: 0, turnsSinceCoreProgress: 0 };
    const result = await review(
      isUsedUp ? { ...calm, rotSignals: [] } : watch.isWaiting() ? calm : input,
    );
    if (result.freshStartsUsed > 0) usedBy.set(input.sandboxId, result.freshStartsUsed);
    return result;
  };
}
