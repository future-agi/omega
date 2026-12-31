// The saved points of a LangGraph chat, read from the graph's own saved state beside each one (`native`): which steps ran just before it,
// and the values the graph held. The run's own record names one step for the whole graph and holds none of its values. Pure.
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { isRecord } from "../util/shared-guards.js";

export interface GraphPoint {
  /** The steps that ran just before it was saved; none where the graph does not say so (an edited state, a parent on another page). */
  readonly ran: readonly string[];
  /** The input of a turn, before any step. */
  readonly start: boolean;
  /** The graph's values at the point. */
  readonly values: Readonly<Record<string, unknown>> | undefined;
}

/** The phases of a run's last point, which the graph itself does not save: it holds what the point before it held. */
const ENDS: ReadonlySet<string> = new Set(["waiting", "failed", "finished"]);
/** LangGraph's name for the place a turn's input is written from: no step of the graph. */
const INPUT = "__start__";

const runOf = (item: StudioCheckpointState): string | undefined =>
  Object.hasOwn(item, "runId") ? item.runId : undefined;

/** One entry for each item (newest first, as History lists them); undefined for a point that no LangGraph state belongs to. */
export function graphPoints(
  items: readonly StudioCheckpointState[],
): readonly (GraphPoint | undefined)[] {
  const native = items.map((item) => (Object.hasOwn(item, "native") ? item.native : undefined));
  const byId = new Map(
    native.flatMap((state) =>
      state === undefined ? [] : [[state.checkpoint.checkpoint_id, state] as const],
    ),
  );
  return items.map((item, index) => {
    const own = native[index];
    if (own === undefined) {
      if (!Object.hasOwn(item, "checkpoint") || !ENDS.has(item.checkpoint.phase)) return undefined;
      const run = runOf(item),
        last =
          run === undefined
            ? undefined
            : native.find(
                (state, at) => at > index && state !== undefined && runOf(items[at]!) === run,
              );
      return last === undefined
        ? undefined
        : { ran: [], start: false, values: isRecord(last.values) ? last.values : undefined };
    }
    const source = own.metadata.source;
    // LangGraph ran what the parent had scheduled next, all of it in one step.
    const parent =
      source !== "loop" || own.parent_checkpoint === null
        ? undefined
        : byId.get(own.parent_checkpoint.checkpoint_id);
    const ran = [...new Set(parent?.next ?? [])];
    return {
      ran: ran.filter((id) => id !== INPUT),
      start: source === "input" || (ran.length > 0 && ran.every((id) => id === INPUT)),
      values: isRecord(own.values) ? own.values : undefined,
    };
  });
}
