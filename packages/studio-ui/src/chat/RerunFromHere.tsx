// "Rerun from here" on one message: a replay of the run from the checkpoint that message was newest at (never an edit),
// then the route follows the new run as the send box does. Changed code is said in one line with "Run with the current
// code"; any other refusal is one plain line.

import { useEffect, useRef, useState, type ReactElement } from "react";
import { useOptionalBreakpoints } from "../breakpoints/breakpoints-context.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { rerunRefusal, type RerunRefusal } from "./bridge-rerun.js";

export function RerunFromHere({ runId, checkpointId, label, onStarted, busy, setBusy }: {
  readonly runId: string; readonly checkpointId: string; readonly onStarted: (run: { readonly id: string }) => void;
  /** Names the message for a screen reader: every message has the same visible words. */
  readonly label: string;
  /** One rerun starts at a time on the screen (a click while another is starting does nothing). */
  readonly busy: boolean; readonly setBusy: (busy: boolean) => void;
}): ReactElement {
  const { connection } = useConnection();
  const breakpoints = useOptionalBreakpoints();
  const [starting, setStarting] = useState(false);
  const [refusal, setRefusal] = useState<RerunRefusal | undefined>();
  // A rerun that settles after this message's action is gone (the person moved on) says nothing here.
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const start = (acknowledgeDrift: boolean) => {
    if (starting || busy) return;
    setStarting(true);
    setBusy(true);
    setRefusal(undefined);
    const savedBreakpoints = breakpoints?.sendable();
    connection.call((api) => api.fork(runId, { checkpointId, ...(acknowledgeDrift ? { acknowledgeDrift: true } : {}), ...(savedBreakpoints === undefined ? {} : { breakpoints: savedBreakpoints }) }, { background: true })).then(
      (answer) => { setBusy(false); if (alive.current) onStarted(answer.run); },
      (error: unknown) => { setBusy(false); if (!alive.current) return; setStarting(false); setRefusal(rerunRefusal(error, connection.info)); }
    );
  };
  return (
    <div className="chat-rerun">
      <button type="button" className="link-button" aria-label={starting ? undefined : `Rerun from here: ${label}`} aria-busy={starting || busy} onClick={() => start(false)} data-testid="chat-rerun"
        title="Runs the graph again from this message; the messages before it are kept.">
        {starting ? "Starting…" : "Rerun from here"}
      </button>
      {refusal !== undefined && (
        <p className="quiet" role="alert" data-testid="chat-rerun-refusal">
          {refusal.text}
          {refusal.drift && <>{" "}<button type="button" className="link-button" onClick={() => start(true)} data-testid="chat-rerun-current">Run with the current code</button></>}
        </p>
      )}
    </div>
  );
}
