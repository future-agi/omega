// Stops the ticked runs of the runs list that are still going, after an inline confirmation: one call for up to 100 of them
// (POST /studio/v1/runs/cancel). A stopped run keeps every step and checkpoint it made; it is never rolled back. The server
// stops them one after the other and ends at the first it cannot stop, so then the page asks for each of the rest by itself.
import { useEffect, useRef, useState, type ReactElement } from "react";
import { StudioClientError, type StudioRunListItem } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { serverRefusedWords } from "../connection/caller-may.js";

const GOING: ReadonlySet<string> = new Set(["queued", "running", "waiting", "paused"]);
/** Whether a run can still be stopped. */
export const isGoing = (run: Pick<StudioRunListItem, "status">): boolean => GOING.has(run.status);

const AT_ONCE = 100;
const runs = (count: number): string => `${count} ${count === 1 ? "run" : "runs"}`;
const words = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface StopResult {
  readonly stopped: number;
  /** They ended by themselves before the stop reached them. */
  readonly finished: number;
  /** The runs that could not be stopped, each with the server's reason. */
  readonly failed: ReadonlyMap<string, string>;
}

/** The one call of the client that this needs. */
export interface RunStopper {
  cancelRuns(selection: { readonly runIds: readonly string[] }): Promise<{
    readonly control: {
      readonly result: { readonly skipped?: readonly { readonly why: string }[] };
    };
  }>;
}

/** Stops these runs. Throws what is no matter of one run: no connection, or a caller who may not stop runs. */
export async function stopRuns(api: RunStopper, ids: readonly string[]): Promise<StopResult> {
  let stopped = 0;
  let finished = 0;
  const failed = new Map<string, string>();
  const ask = async (runIds: readonly string[]): Promise<unknown> => {
    try {
      const { control } = await api.cancelRuns({ runIds });
      // One that reads cancelled was stopped in this very stop, by a call that ended at another run.
      const ended = (control.result.skipped ?? []).filter(({ why }) => why !== "cancelled").length;
      finished += ended;
      stopped += runIds.length - ended;
      return undefined;
    } catch (error) {
      // Not found, not to be stopped, or not in time: that is about one run.
      if (error instanceof StudioClientError && [404, 409, 503].includes(error.status))
        return error;
      throw error;
    }
  };
  for (let from = 0; from < ids.length; from += AT_ONCE) {
    const part = ids.slice(from, from + AT_ONCE);
    if ((await ask(part)) === undefined) continue;
    for (const id of part) {
      const error = await ask([id]);
      if (error !== undefined) failed.set(id, words(error));
    }
  }
  return { stopped, finished, failed };
}

export function stopResultWords({ stopped, finished, failed }: StopResult): string {
  const said = [
    ...(stopped > 0 ? [`Stopped ${runs(stopped)}.`] : []),
    ...(finished > 0
      ? [`${runs(finished)} had already ended.`]
      : stopped === 0 && failed.size === 0
        ? ["Nothing to stop."]
        : []),
    ...(failed.size > 0
      ? [`Couldn't stop ${runs(failed.size)}: ${[...new Set(failed.values())].join(" ")}`]
      : []),
  ];
  return said.join(" ");
}

const waitingWords = (waiting: number, all: number): string => {
  if (waiting === all) return all === 1 ? "It waits" : "They wait";
  return `${waiting} of them ${waiting === 1 ? "waits" : "wait"}`;
};

export function StopRuns({
  going,
  done,
}: {
  /** The ticked runs that can still be stopped; at least one. */
  readonly going: readonly StudioRunListItem[];
  /** The runs were asked to stop: what came of it, and the ones that could not be stopped. */
  readonly done: (words: string, failed: readonly string[]) => void;
}): ReactElement {
  const { connection } = useConnection();
  const [asking, setAsking] = useState(false);
  const [stopping, setStopping] = useState(false);
  const active = useRef(true);
  const keep = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  const count = going.length;
  const waiting = going.filter((run) => run.status === "waiting").length;
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  // The question takes the focus of the button it replaces, and gives it back.
  useEffect(() => {
    if (asking) keep.current?.focus();
    else if (asked.current) opener.current?.focus();
    asked.current = asking;
  }, [asking]);
  const stop = async (): Promise<void> => {
    setStopping(true);
    const ids = going.map((run) => run.id);
    const result = await connection
      .call((api) => stopRuns(api, ids))
      .then(
        (all) => ({ words: stopResultWords(all), failed: [...all.failed.keys()] }),
        (error: unknown) => ({
          words: `Couldn't stop the runs: ${serverRefusedWords(error) ?? words(error)}`,
          failed: ids,
        }),
      );
    if (!active.current) return;
    setStopping(false);
    setAsking(false);
    done(result.words, result.failed);
  };
  if (!asking)
    return (
      <p className="runs-stop">
        <button
          ref={opener}
          type="button"
          className="button"
          data-variant="secondary"
          data-testid="runs-stop"
          onClick={() => setAsking(true)}
        >
          Stop {runs(count)}
        </button>
      </p>
    );
  return (
    <div className="runs-toolbar" role="group" aria-label="Confirm stop">
      <p className="sheet-text">
        {`Stop ${runs(count)}? What ${count === 1 ? "it" : "they"} did so far stays, but a stopped run can't go on.`}
        {waiting > 0 &&
          ` ${waitingWords(waiting, count)} for an answer, which nobody can give any more then.`}
      </p>
      <div className="sheet-actions">
        {stopping ? (
          <span className="muted" role="status">
            Stopping…
          </span>
        ) : (
          <>
            <button
              type="button"
              className="button"
              data-variant="danger"
              data-testid="runs-stop-confirm"
              onClick={() => {
                void stop();
              }}
            >
              Stop {runs(count)}
            </button>
            <button
              ref={keep}
              type="button"
              className="button"
              data-variant="secondary"
              data-testid="runs-stop-keep"
              onClick={() => setAsking(false)}
            >
              Keep {count === 1 ? "it" : "them"} running
            </button>
          </>
        )}
      </div>
    </div>
  );
}
