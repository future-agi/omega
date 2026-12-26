// Reading what a graph that another framework ran did, once its run has stopped: one concern. The run's totals and its
// stream of tasks (no text pieces, no saved states), put into the run's record (graph-steps.ts). The page's own run and the
// story's turns both ask, so one answer for a run as it is now serves both.
//
// The totals say at once which steps ran. The tasks take the server a while in a run with very many events (10,000: a few
// seconds), so the steps are shown before them, and what each was given and returned follows. Where an event was too long to
// be stored, the stream of tasks does not tell of its task at all: then the run's events are read, which do, up to a bound.

import type {
  StudioEventStream,
  StudioRunView,
  StudioStreamHandlers,
} from "@omega/studio-protocol/client";
import type { StudioConnection } from "../connection/connection.js";
import {
  GraphTasks,
  graphTotals,
  ranElsewhere,
  tasksLeftOut,
  withGraphSteps,
} from "./graph-steps.js";
import { readRunTotals, servesRunTotals, type TurnTotals } from "./run-totals.js";

export interface GraphRun {
  readonly view: StudioRunView;
  readonly totals: TurnTotals | undefined;
}
interface Reading {
  readonly totals: Promise<TurnTotals | undefined>;
  readonly whole: Promise<GraphRun>;
}

/** A stream of a stopped run ends by itself; one that does not is left after this long, with what it told. */
const READ_MS = 60_000;
/** Characters of a run's events that are read to find a task that was left out. */
const MOST = 16_000_000;
/** The tasks of most runs come within this time: only after it are the steps shown without their values. */
const SOON_MS = 250;
const KEPT = 40;
const kept = new WeakMap<StudioConnection, Map<string, Reading>>();

async function follow(
  open: (handlers: StudioStreamHandlers) => StudioEventStream,
  most = Number.POSITIVE_INFINITY,
): Promise<GraphTasks | undefined> {
  const tasks = new GraphTasks();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), READ_MS);
  let read = 0;
  const onFrame = (frame: { readonly event: string; readonly data: string }) => {
    read += frame.data.length;
    if (read > most) controller.abort();
    else tasks.see(frame);
  };
  try {
    await open({ lastEventId: "0", signal: controller.signal, onFrame }).done;
  } catch {
    // It could not be read, or not to its end.
    return undefined;
  } finally {
    clearTimeout(timer);
  }
  return controller.signal.aborted ? undefined : tasks;
}

function begin(
  connection: StudioConnection,
  view: StudioRunView,
  given: TurnTotals | undefined,
): Reading {
  const totals =
    given !== undefined
      ? Promise.resolve(given)
      : servesRunTotals(connection.info?.capabilities)
        ? connection.call((api) => readRunTotals(api, view.id)).catch(() => undefined)
        : Promise.resolve(undefined);
  const whole = (async () => {
    const alone = await follow((handlers) =>
      connection.api.streamRunModes(view.id, ["tasks"], handlers, false),
    );
    const read = await totals;
    const tasks =
      alone !== undefined && !tasksLeftOut(view, read, alone)
        ? alone
        : await follow((handlers) => connection.api.streamRun(view.id, handlers), MOST);
    const shown = withGraphSteps(view, read, tasks);
    return { view: shown, totals: graphTotals(shown, read) };
  })();
  return { totals, whole };
}

/**
 * The run as it is shown: with the graph's own steps, or as it was given when Studio ran it itself. `early` gets it with
 * the steps alone when their values take longer.
 */
export async function readGraphRun(
  connection: StudioConnection,
  view: StudioRunView,
  totals?: TurnTotals,
  early?: (run: GraphRun) => void,
): Promise<GraphRun> {
  if (!ranElsewhere(view)) return { view, totals };
  const runs = kept.get(connection) ?? new Map<string, Reading>();
  kept.set(connection, runs);
  const key = `${view.id} ${view.status} ${view.updatedAt} ${view.checkpoints.length}`;
  const reading = runs.get(key) ?? begin(connection, view, totals);
  runs.set(key, reading);
  if (runs.size > KEPT) runs.delete(runs.keys().next().value!);
  if (early !== undefined) {
    const soon = new Promise<undefined>((resolve) => {
      setTimeout(() => resolve(undefined), SOON_MS);
    });
    if ((await Promise.race([reading.whole, soon])) === undefined) {
      const read = await Promise.race([reading.totals, reading.whole.then(() => undefined)]);
      const shown = withGraphSteps(view, read, "reading");
      if (shown !== view) early({ view: shown, totals: graphTotals(shown, read) });
    }
  }
  const run = await reading.whole;
  // Nothing was learnt (the server could not be reached): the next one asks again.
  if (run.view === view && runs.get(key) === reading) runs.delete(key);
  return run;
}
