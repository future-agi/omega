/**
 * What `/goal` and `/side` set is said to the model in front of every message. These are words of the chat that they were typed
 * in, so they go with it when it is deleted. `/new` leaves them.
 */
import type { GoalLoop } from "./goal-loop.js";
import type { ChatOperatorState } from "./operator-state.js";

export interface GoalAndSideNotes {
  /** Said before the chat is deleted; undefined when nothing is set. */
  readonly goToo: () => string | undefined;
  /** Takes them away, also the goal of `/goal run`, and says for the receipt which there were. */
  readonly forget: () => { readonly line: string; readonly cleared: readonly string[] } | undefined;
}

export function goalAndSideNotes(
  state: Pick<ChatOperatorState, "goal" | "sideNotes">,
  run?: Pick<GoalLoop, "snapshot" | "forget">,
): GoalAndSideNotes {
  /** One that `/goal resume` could go on with counts too. */
  const isUnderWay = (): boolean => {
    const { objective = "", stopReason } = run?.snapshot() ?? {};
    return objective !== "" && stopReason !== "objective-met";
  };
  const set = () => {
    const hasGoal = state.goal !== undefined || isUnderWay();
    const notes = state.sideNotes.length;
    if (!hasGoal && notes === 0) return undefined;
    const theNotes = notes === 1 ? "side note" : "side notes";
    return {
      names: !hasGoal
        ? `Your ${theNotes}`
        : `Your goal${notes === 0 ? "" : ` and your ${theNotes}`}`,
      isOne: (hasGoal ? 1 : 0) + notes === 1,
      cleared: [...(hasGoal ? ["goal"] : []), ...(notes === 0 ? [] : ["sideNotes"])],
    };
  };
  return {
    goToo() {
      const now = set();
      return now === undefined ? undefined : `${now.names} ${now.isOne ? "goes" : "go"} too.`;
    },
    forget() {
      const now = set();
      state.goal = undefined;
      state.sideNotes.length = 0;
      run?.forget();
      if (now === undefined) return undefined;
      return { line: `${now.names} ${now.isOne ? "is" : "are"} gone too.`, cleared: now.cleared };
    },
  };
}
