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
  /** Somebody else stopped them first. */
  readonly elsewhere: number;
  /** The runs that could not be stopped, each with what the server said of it. */
  readonly failed: ReadonlyMap<string, StudioClientError>;
  /** What ended the whole stop (no connection, a caller who may not stop runs), and the runs it had not settled then. */
  readonly broken?: { readonly error: unknown; readonly left: readonly string[] };
}

/** The one call of the client that this needs. */
export interface RunStopper {
  cancelRuns(selection: { readonly runIds: readonly string[] }): Promise<{
    readonly control: {
      readonly result: { readonly skipped?: readonly { readonly why: string }[] };
    };
  }>;
}

/** Stops these runs and says what came of each, also when it could not go on to the end. */
export async function stopRuns(api: RunStopper, ids: readonly string[]): Promise<StopResult> {
  let stopped = 0;
  let finished = 0;
  let elsewhere = 0;
  const failed = new Map<string, StudioClientError>();
  /** `again`: a call for these runs stopped some of them before it ended, so one that reads cancelled now was stopped by that call. */
  const ask = async (
    runIds: readonly string[],
    again: boolean,
  ): Promise<StudioClientError | undefined> => {
    try {
      const { control } = await api.cancelRuns({ runIds });
      const skipped = control.result.skipped ?? [];
      const cancelled = skipped.filter(({ why }) => why === "cancelled").length;
      finished += skipped.length - cancelled;
      if (!again) elsewhere += cancelled;
      stopped += runIds.length - skipped.length + (again ? cancelled : 0);
      return undefined;
    } catch (error) {
      // Not found, not to be stopped, or not in time: that is about one run.
      if (error instanceof StudioClientError && [404, 409, 503].includes(error.status))
        return error;
      throw error;
    }
  };
  let settled = 0;
  try {
    for (let from = 0; from < ids.length; from += AT_ONCE) {
      const part = ids.slice(from, from + AT_ONCE);
      const ended = await ask(part, false);
      if (ended !== undefined) {
        for (const id of part) {
          // The server looks for every run before it stops the first: a call that ended at one that is gone stopped none.
          const error = await ask([id], ended.status !== 404);
          if (error !== undefined) failed.set(id, error);
          settled += 1;
        }
      } else settled += part.length;
    }
  } catch (error) {
    return { stopped, finished, elsewhere, failed, broken: { error, left: ids.slice(settled) } };
  }
  return { stopped, finished, elsewhere, failed };
}

/** The server makes no difference between a run that is gone and one this caller may not stop, and names it by its whole id. */
const reasonOf = (error: StudioClientError, one: boolean): string =>
  error.status === 404
    ? one
      ? "it is gone, or you may not stop it."
      : "they are gone, or you may not stop them."
    : words(error);

export function stopResultWords({
  stopped,
  finished,
  elsewhere,
  failed,
  broken,
}: StopResult): string {
  const said = stopped > 0 ? [`Stopped ${runs(stopped)}.`] : [];
  const before = finished + elsewhere;
  if (before > 0)
    said.push(`${runs(before)} had already ended${elsewhere > 0 ? " or been stopped" : ""}.`);
  const missing = [...failed.values()].filter((error) => error.status === 404);
  const others = [...failed.values()].filter((error) => error.status !== 404);
  if (others.length > 0)
    said.push(
      `Couldn't stop ${runs(others.length)}: ${[...new Set(others.map((error) => reasonOf(error, true)))].join(" ")}`,
    );
  if (missing.length > 0)
    said.push(
      `Couldn't stop ${runs(missing.length)}: ${reasonOf(missing[0]!, missing.length === 1)}`,
    );
  if (broken !== undefined) {
    const why = serverRefusedWords(broken.error) ?? words(broken.error);
    said.push(
      said.length === 0
        ? `Couldn't stop the runs: ${why}`
        : `Couldn't stop the other ${runs(broken.left.length)}: ${why}`,
    );
  }
  return said.length === 0 ? "Nothing to stop." : said.join(" ");
}

const waitingWords = (waiting: number, all: number): string => {
  if (waiting === all) return all === 1 ? "It waits" : "They wait";
  return `${waiting} of them ${waiting === 1 ? "waits" : "wait"}`;
};

export function StopRuns({
  going,
  done,
  onHold,
}: {
  /** The ticked runs that can still be stopped; at least one. */
  readonly going: readonly StudioRunListItem[];
  /**
   * The runs were asked to stop: what came of it, and the ones that still go. Also called when this is no longer shown: the
   * ticks, and with them this question, go when the filter changes, and the runs are stopped all the same.
   */
  readonly done: (words: string, failed: readonly string[]) => void;
  /** Called while the confirmation question or stop request is open, so the runs list does not shift underneath it. */
  readonly onHold?: (held: boolean) => void;
}): ReactElement {
  const { connection } = useConnection();
  const [asking, setAsking] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [chosen, setChosen] = useState<readonly StudioRunListItem[]>();
  const active = useRef(true);
  const busy = useRef<HTMLSpanElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  const shown = chosen ?? going;
  const count = shown.length;
  const waiting = shown.filter((run) => run.status === "waiting").length;
  useEffect(() => {
    onHold?.(asking || stopping);
    return () => {
      onHold?.(false);
    };
  }, [asking, stopping, onHold]);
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
  // Both buttons go while it stops: the word that says so has the focus until the list says what came of it.
  useEffect(() => {
    if (stopping) busy.current?.focus();
  }, [stopping]);
  const stop = async (): Promise<void> => {
    setStopping(true);
    const ids = shown.map((run) => run.id);
    const result = await connection
      .call((api) => stopRuns(api, ids))
      .catch(
        (error: unknown): StopResult => ({
          stopped: 0,
          finished: 0,
          elsewhere: 0,
          failed: new Map(),
          broken: { error, left: ids },
        }),
      );
    if (active.current) {
      setStopping(false);
      setAsking(false);
      setChosen(undefined);
    }
    // A run that is gone is in no row any more: its tick goes with it.
    const still = [...result.failed].filter(([, error]) => error.status !== 404);
    done(stopResultWords(result), [...still.map(([id]) => id), ...(result.broken?.left ?? [])]);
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
          onClick={() => {
            setChosen(going);
            setAsking(true);
          }}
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
          <span ref={busy} tabIndex={-1} className="muted" role="status">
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
              onClick={() => {
                setAsking(false);
                setChosen(undefined);
              }}
            >
              Keep {count === 1 ? "it" : "them"} running
            </button>
          </>
        )}
      </div>
    </div>
  );
}
