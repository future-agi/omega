import { useEffect, useRef, useState, type ReactElement } from "react";
import { useConnection } from "../connection/ConnectionProvider.js";
import { SavedEvaluatorPicker, type SavedCheck } from "../experiments/SavedEvaluatorPicker.js";

type Draft = { readonly runId: string; readonly connection: unknown; readonly picked: readonly SavedCheck[]; readonly scoring: boolean; readonly error?: string | undefined; readonly tooMany?: boolean };

/** The most saved checks one scoring can name, as the experiment form enforces. */
const MOST_CHECKS = 20;
/** A line that appears while scoring or on failure takes focus, since the button that was focused is gone. */
const focusLine = (line: HTMLElement | null): void => { line?.focus(); };

/** Scores a stored run with saved checks; the saved results beside it read `onScored` to show the new record. */
export function ScoreRun(props: { readonly runId: string; readonly onScored: () => void }): ReactElement | null {
  const runId = Object.hasOwn(props, "runId") ? props.runId : undefined;
  const onScored = Object.hasOwn(props, "onScored") ? props.onScored : undefined;
  const { connection, gate } = useConnection();
  const [stored, setStored] = useState<Draft>();
  // Each submit and each change of target takes a new number; a completion for an older number changes nothing.
  const request = useRef(0);
  // True from the click to the completion of the request that is current: a second click before the commit sends nothing.
  const inFlight = useRef(false);
  // A changed target starts clean, and an earlier request's completion is ignored. An effect, not the render, so a
  // discarded or repeated render changes nothing.
  useEffect(() => { request.current += 1; inFlight.current = false; setStored(undefined); }, [runId, connection]);
  if (runId === undefined) return null;
  const current = stored?.runId === runId && stored.connection === connection;
  const draft: Draft = current ? stored : { runId, connection, picked: [], scoring: false };
  const canScore = draft.picked.length > 0 && gate?.kind === "ready" && !draft.scoring;
  // Finishing keeps whatever was picked meanwhile.
  const settle = (mine: number, error?: string): void => {
    if (request.current !== mine) return;
    inFlight.current = false;
    setStored((now) => now === undefined || now.runId !== runId || now.connection !== connection ? now : { ...now, scoring: false, error });
  };
  const score = (): void => {
    if (inFlight.current) return;
    inFlight.current = true;
    const picked = draft.picked;
    const mine = request.current += 1;
    setStored({ ...draft, scoring: true, error: undefined, tooMany: false });
    connection.call((api) => api.runs.evaluate(runId, { evaluators: picked.map((check) => ({ ref: check.ref })) })).then(
      () => { if (request.current === mine) { settle(mine); onScored?.(); } },
      (error: unknown) => settle(mine, error instanceof Error ? error.message : String(error))
    );
  };
  // A gate that is not ready cannot send: no box is offered that could never be used.
  if (gate?.kind !== "ready") return null;
  return (
    <section aria-label="Score with saved checks">
      <SavedEvaluatorPicker readsOnOpen selected={draft.picked} onChange={(picked) => {
        if (picked.length > MOST_CHECKS) { setStored({ ...draft, error: undefined, tooMany: true }); return; }
        setStored({ ...draft, picked, error: undefined, tooMany: false });
      }} />
      {draft.tooMany === true && <p className="problem" role="status" data-testid="score-limit">Choose at most {MOST_CHECKS} checks in total. Uncheck a check and try again.</p>}
      {draft.scoring && <p role="status" tabIndex={-1} ref={focusLine} data-testid="score-status">Scoring this run…</p>}
      {canScore && <button type="button" className="button" data-testid="score-run" onClick={score}>Score this run</button>}
      {draft.error !== undefined && <p className="problem" role="alert" tabIndex={-1} ref={focusLine} data-testid="score-alert">Could not score this run: {draft.error}</p>}
    </section>
  );
}
