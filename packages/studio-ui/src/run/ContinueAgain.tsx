// Asked before a cut-off run goes on (one concern): Continue starts the step that was at work again from its beginning, so
// a payment or a mail it had already sent goes out twice. Every Continue of a run passes here, the keyboard's too. Where a
// journal of the calls is known to be kept (omega serve, cut-off.ts keepsCalls), the run went with one and it was cut off hard, an agent's or a
// tool's step is not asked about: the run stops at a call whose outcome is not known, and the failure card says so.

import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import type { StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { useModalFocus } from "../app/useModalFocus.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { cutOffSteps, keepsCalls, stepNames, type CutOffStep } from "./cut-off.js";
import type { RunPhase } from "./status.js";

/** What Continue does to the steps that were at work: the sentence omega dev says in the terminal too. */
export function againWords(steps: readonly Pick<CutOffStep, "name">[]): string {
  const names = stepNames(steps);
  return steps.length > 1
    ? `The steps ${names} start again from their beginning; what they already did outside the graph can happen a second time.`
    : `The step ${names === "" ? "that was at work" : names} starts again from its beginning; what it already did outside the graph can happen a second time.`;
}

/** The first press of a double click brings the question; the second one comes within this time, and is no answer to it. */
const DOUBLE_PRESS_MS = 500;
/** So little the pointer moves between the two. */
const DOUBLE_PRESS_PX = 12;

export function ContinueAgainSheet({
  steps,
  confirm,
  close,
  look,
}: {
  /** The steps that run again; none when the run could not be read. */
  readonly steps: readonly CutOffStep[];
  readonly confirm: () => void;
  readonly close: () => void;
  /** Shows one step, so that a person can look first. */
  readonly look?: ((id: string) => void) | undefined;
}): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  useModalFocus(root, close, "#continue-again-keep");
  const names = stepNames(steps),
    one = steps.length === 1;
  const came = useRef(Date.now());
  const moved = useRef(0);
  const beganBeside = useRef(false);
  const justCame = () => Date.now() - came.current < DOUBLE_PRESS_MS;
  return (
    <div
      className="sheet-backdrop"
      onPointerMove={(event) => {
        moved.current += Math.abs(event.movementX) + Math.abs(event.movementY);
      }}
      onPointerDown={(event) => {
        beganBeside.current = event.target === event.currentTarget && !justCame();
      }}
      // Where the question came under the pointer, the second press must not run the step again.
      onClickCapture={(event) => {
        if (event.detail > 0 && justCame() && moved.current < DOUBLE_PRESS_PX)
          event.stopPropagation();
      }}
      // Only a press that began beside the question closes it.
      onClick={() => {
        if (beganBeside.current) close();
      }}
      data-testid="continue-again-backdrop"
    >
      <div
        ref={root}
        className="sheet"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="continue-again-title"
        aria-describedby="continue-again-text"
        onClick={(event) => event.stopPropagation()}
        data-testid="continue-again"
      >
        <h2 id="continue-again-title" className="sheet-title">
          {names === "" ? "Continue this run?" : `Run ${names} again?`}
        </h2>
        <p id="continue-again-text" className="sheet-text">
          {againWords(steps)} A payment or a mail would go out twice; a step that only reads does no
          harm. Every finished step is kept.
        </p>
        <div className="sheet-actions deploy-actions">
          <button
            type="button"
            className="button"
            data-variant="primary"
            onClick={confirm}
            data-testid="continue-again-confirm"
          >
            {names === "" ? "Continue" : one ? "Run it again" : "Run them again"}
          </button>
          {look !== undefined && one && names !== "" && (
            <button
              type="button"
              className="button"
              data-variant="secondary"
              onClick={() => {
                close();
                look(steps[0]!.id);
              }}
              data-testid="continue-again-look"
            >
              Look at it first
            </button>
          )}
          <button
            type="button"
            id="continue-again-keep"
            className="button"
            data-variant="secondary"
            onClick={close}
            data-testid="continue-again-keep"
          >
            Not now
          </button>
        </div>
      </div>
    </div>
  );
}

export interface ContinueGuard {
  /** Continues `runId`, after the question when a step that can act outside runs again; `view` is that run as the page read it. */
  readonly ask: (runId: string, view?: StudioRunView | undefined) => void;
  readonly sheet: ReactElement | null;
}

/**
 * `go` continues a run; `ask` puts the question before it. `shown` is the run on screen, whose view is taken when `ask` gets
 * none. A run whose reading is older than its stop is read again first, and asked about in general words when it cannot be:
 * once at a time, and what comes back counts only while the person has decided nothing else since.
 */
export function useContinueGuard({
  shown,
  entry,
  graph,
  go,
  look,
}: {
  readonly shown:
    | {
        readonly runId: string;
        readonly status: RunPhase;
        readonly view: StudioRunView | undefined;
      }
    | undefined;
  /** The entry the runs are of, as the server lists it. */
  readonly entry: object | undefined;
  readonly graph: StudioGraphDocument | undefined;
  readonly go: (runId: string) => void;
  readonly look?: ((id: string) => void) | undefined;
}): ContinueGuard {
  const { connection } = useConnection();
  const [asked, setAsked] = useState<
    { readonly runId: string; readonly steps: readonly CutOffStep[] } | undefined
  >();
  const latest = useRef({ shown, entry, graph, go });
  latest.current = { shown, entry, graph, go };
  // The reading that is on its way. Taken away, its answer is not looked at any more.
  const reading = useRef<{ readonly runId: string } | undefined>(undefined);
  // Another turn on screen (the Back button): the question about the one before goes, and so does a reading for it.
  const shownId = shown?.runId;
  useEffect(() => {
    if (reading.current?.runId !== shownId) reading.current = undefined;
    setAsked((current) => (current?.runId === shownId ? current : undefined));
  }, [shownId]);
  useEffect(
    () => () => {
      reading.current = undefined;
    },
    [],
  );
  const ask = useCallback(
    (runId: string, given?: StudioRunView | undefined) => {
      const here = latest.current.shown?.runId === runId ? latest.current.shown : undefined;
      const decide = (view: StudioRunView) => {
        reading.current = undefined;
        const kept = keepsCalls(latest.current.entry, connection.info?.server?.name);
        const steps = cutOffSteps(view, latest.current.graph).filter(
          (step) => step.acts && !(kept && step.journaled),
        );
        if (steps.length > 0) setAsked({ runId, steps });
        else latest.current.go(runId);
      };
      const read = given ?? here?.view;
      if (read?.status === "interrupted") decide(read);
      else if ((here?.status ?? read?.status) === "paused") {
        reading.current = undefined;
        latest.current.go(runId);
      }
      // Continue is offered as soon as the run is known to be cut off; what the page holds of it can be from before that. Then
      // it is read again: an older reading names the wrong step, or none.
      else if (reading.current?.runId !== runId) {
        const own = { runId };
        reading.current = own;
        void connection
          .call((api) => api.getRun(runId))
          .then(
            (fresh) => {
              if (reading.current === own) decide(fresh);
            },
            () => {
              if (reading.current !== own) return;
              reading.current = undefined;
              setAsked({ runId, steps: [] });
            },
          );
      }
    },
    [connection],
  );
  const close = useCallback(() => {
    reading.current = undefined;
    setAsked(undefined);
  }, []);
  return {
    ask,
    sheet:
      asked === undefined ? null : (
        <ContinueAgainSheet
          steps={asked.steps}
          close={close}
          confirm={() => {
            close();
            latest.current.go(asked.runId);
          }}
          look={look}
        />
      ),
  };
}
